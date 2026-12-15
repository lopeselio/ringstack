/** Text with every `api-key=` value masked, so no message the page shows can leak the build's Helius key. */
export function redactApiKey(text: string): string {
  return text.replace(/api-key=[^&\s"'<>)]+/g, "api-key=redacted");
}
