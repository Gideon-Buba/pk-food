/** +2348012345678 → 08012345678, which is how people type their own number. */
export function localPhone(phone: string | null | undefined): string {
  if (!phone) return '';
  return phone.startsWith('+234') ? `0${phone.slice(4)}` : phone;
}

/** Any form checkout accepts → +2348012345678, the form profiles are saved in. */
export function intlPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.startsWith('234') ? `+${digits}` : `+234${digits.replace(/^0/, '')}`;
}
