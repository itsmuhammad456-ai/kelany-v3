/** Minimal typing for the `qrcode` package (no bundled types). Only
 *  the server-side data-URL renderer used for review-link QR codes. */
declare module 'qrcode' {
  const QRCode: {
    toDataURL(
      text: string,
      options?: { width?: number; margin?: number; errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H' }
    ): Promise<string>;
  };
  export default QRCode;
}
