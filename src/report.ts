/** The first non-empty report line, without its leading `#`s: the short name of the bug. */
export function reportTitle(report: string): string {
  for (const line of report.split("\n")) {
    const text = line.trim().replace(/^#+\s*/, "").trim();
    if (text !== "") return text;
  }
  return "";
}
