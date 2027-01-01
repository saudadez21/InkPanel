// JSON.parse keeps the last value for each key. Compare the number of
// fields before and after parsing, skipping colons inside quoted strings.
export function hasDuplicateFields(text: string, value: unknown) {
  const keys = (json: string) => (json.match(/"(?:[^"\\]|\\.)*"|:/g) ?? []).filter(token => token === ":").length;
  return keys(text) !== keys(JSON.stringify(value));
}
