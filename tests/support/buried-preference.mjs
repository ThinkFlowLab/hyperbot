export const signatureRequest = "Sign a cobalt release brief using my saved signature. Return only the signature.";

// Keep the target outside both the recent window and the extra indexed
// candidates. A focused search for cobalt still finds the saved preference.
export const archiveNotes = Array.from({ length: 140 }, (_, i) => i < 5
  ? `Release archive ${i}: sign a receipt using my saved signature. Return only the receipt.`
  : `Release archive ${i} uses ordinary filing.`);
