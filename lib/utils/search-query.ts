export type SearchQuery = {
  text: string[];
  from: string[];
  subject: string[];
};

const OPERATORS = new Set(["from", "subject"]);

export function parseSearchQuery(input: string): SearchQuery {
  const result: SearchQuery = { text: [], from: [], subject: [] };
  let i = 0;
  const n = input.length;

  const readValue = (): string => {
    if (input[i] === '"') {
      i++;
      const start = i;
      while (i < n && input[i] !== '"') i++;
      const value = input.slice(start, i);
      if (i < n) i++;
      return value;
    }
    const start = i;
    while (i < n && !/\s/.test(input[i])) i++;
    return input.slice(start, i);
  };

  while (i < n) {
    if (/\s/.test(input[i])) {
      i++;
      continue;
    }

    const opMatch = /^([A-Za-z]+):/.exec(input.slice(i));
    const operator = opMatch && OPERATORS.has(opMatch[1].toLowerCase()) ? opMatch[1].toLowerCase() : null;

    if (operator && opMatch) {
      i += opMatch[0].length;
      const value = readValue().trim();
      if (value) result[operator as "from" | "subject"].push(value);
    } else {
      const value = readValue().trim();
      if (value) result.text.push(value);
    }
  }

  return result;
}

export function isEmptySearchQuery(query: SearchQuery): boolean {
  return query.text.length === 0 && query.from.length === 0 && query.subject.length === 0;
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}
