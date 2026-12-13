import axios from 'axios';
import { FlutterwaveService } from './flutterwave.service';
import { ConfigService } from '../config/config.service';

jest.mock('axios');
const axiosMock = axios as jest.Mocked<typeof axios>;

const httpError = (status: number, message = '') =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { message } } });

describe('FlutterwaveService.verifyByReference', () => {
  const service = new FlutterwaveService({ flutterwaveSecretKey: 'k' } as ConfigService);

  afterEach(() => jest.resetAllMocks());

  it('returns the transaction when Flutterwave has one', async () => {
    axiosMock.get.mockResolvedValue({ data: { status: 'success', data: { id: 1, tx_ref: 'o_1', status: 'successful' } } });
    await expect(service.verifyByReference('o_1')).resolves.toMatchObject({ id: 1 });
  });

  it('returns null only when Flutterwave says there is no such transaction', async () => {
    axiosMock.get.mockRejectedValueOnce(httpError(400, 'No transaction was found for this id'));
    await expect(service.verifyByReference('o_1')).resolves.toBeNull();

    axiosMock.get.mockRejectedValueOnce(httpError(404));
    await expect(service.verifyByReference('o_1')).resolves.toBeNull();
  });

  it.each([
    [401, 'Invalid authorization key'],
    [403, 'Forbidden'],
    [429, 'Too many requests'],
    [400, 'Invalid request'],
    [503, 'Service unavailable'],
  ])('throws (never "unpaid") on %i %s, so paid orders are not cancelled', async (status, message) => {
    axiosMock.get.mockRejectedValueOnce(httpError(status, message));
    await expect(service.verifyByReference('o_1')).rejects.toThrow();
  });

  it('throws on a network error', async () => {
    axiosMock.get.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(service.verifyByReference('o_1')).rejects.toThrow('ECONNRESET');
  });
});
