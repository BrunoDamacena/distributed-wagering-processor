/** Names, descriptions and label keys come from fixed application definitions. */
export function metricHeader(
  name: string,
  description: string,
  type: 'counter' | 'gauge' | 'histogram',
): string[] {
  return [`# HELP ${name} ${description}`, `# TYPE ${name} ${type}`];
}

export function metricSample(key: string, value: number | bigint): string {
  return `${key} ${value}`;
}
