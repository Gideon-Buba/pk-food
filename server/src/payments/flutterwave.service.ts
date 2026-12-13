import { Injectable, InternalServerErrorException } from '@nestjs/common';
import axios, { AxiosError } from 'axios';
import { ConfigService } from '../config/config.service';

export interface FlutterwaveTransaction {
  id: number;
  tx_ref: string;
  status: 'successful' | 'failed' | 'cancelled' | 'pending' | string;
  amount: number;
  currency: string;
}

interface FlutterwaveEnvelope<T> {
  status: string;
  message: string;
  data: T;
}

export interface InitializeInput {
  txRef: string;
  amount: number;
  redirectUrl: string;
  customerEmail: string;
  customerName: string;
}

/**
 * Thin client for the Flutterwave v3 API. Kept separate from PaymentsService so
 * OrdersService can issue refunds without a circular module dependency.
 */
@Injectable()
export class FlutterwaveService {
  private readonly base = 'https://api.flutterwave.com/v3';

  constructor(private readonly config: ConfigService) {}

  private get headers(): { Authorization: string } {
    return { Authorization: `Bearer ${this.config.flutterwaveSecretKey}` };
  }

  async initialize(input: InitializeInput): Promise<string> {
    const res = await axios.post<FlutterwaveEnvelope<{ link: string }>>(
      `${this.base}/payments`,
      {
        tx_ref: input.txRef,
        amount: input.amount,
        currency: 'NGN',
        redirect_url: input.redirectUrl,
        customer: { email: input.customerEmail, name: input.customerName },
        customizations: { title: 'PK Food', description: 'Food order payment' },
      },
      { headers: this.headers },
    );
    if (res.data.status !== 'success') {
      throw new InternalServerErrorException('Flutterwave initialization failed');
    }
    return res.data.data.link;
  }

  async verify(transactionId: string | number): Promise<FlutterwaveTransaction | null> {
    const res = await axios.get<FlutterwaveEnvelope<FlutterwaveTransaction | null>>(
      `${this.base}/transactions/${transactionId}/verify`,
      { headers: this.headers },
    );
    return res.data.data ?? null;
  }

  /**
   * Look a transaction up by our tx_ref. Returns null when Flutterwave has no
   * transaction for it (the customer never paid). Network and 5xx errors throw,
   * so callers can retry later instead of treating "unknown" as "unpaid".
   */
  async verifyByReference(txRef: string): Promise<FlutterwaveTransaction | null> {
    try {
      const res = await axios.get<FlutterwaveEnvelope<FlutterwaveTransaction | null>>(
        `${this.base}/transactions/verify_by_reference`,
        { headers: this.headers, params: { tx_ref: txRef } },
      );
      return res.data.data ?? null;
    } catch (err) {
      if (isTransactionNotFound(err)) return null;
      // Anything else — bad/expired key (401/403), rate limit, outage — means
      // "couldn't check", never "unpaid". Callers retry later.
      throw err;
    }
  }

  /** Full refund of a successful charge. */
  async refund(transactionId: string): Promise<void> {
    const res = await axios.post<FlutterwaveEnvelope<unknown>>(
      `${this.base}/transactions/${transactionId}/refund`,
      {},
      { headers: this.headers },
    );
    if (res.data.status !== 'success') {
      throw new Error(res.data.message || 'Flutterwave refused the refund');
    }
  }
}

/** Flutterwave's answer when it has no transaction for a reference: 404, or 400 "No transaction was found…". */
export function isTransactionNotFound(err: unknown): boolean {
  const res = (err as AxiosError<{ message?: string }>).response;
  if (!res) return false;
  if (res.status === 404) return true;
  return res.status === 400 && /no transaction/i.test(res.data?.message ?? '');
}

export function describeFlutterwaveError(err: unknown): string {
  const axiosErr = err as AxiosError<{ message?: string }>;
  return axiosErr.response?.data?.message ?? (err instanceof Error ? err.message : 'Unknown error');
}
