import { vi } from "vitest";
import { db } from "@/db";

export interface EmailRow {
  id: string;
  externalId: string;
  userId: string;
  threadId: string;
  subject: string | null;
  date: Date;
  archivedAt: Date | null;
  deletedAt: Date | null;
}

type Descending = { type: "desc"; col: "date" | "id" };

function compare(a: EmailRow, b: EmailRow, order: Descending[]): number {
  for (const { col } of order) {
    if (a[col] > b[col]) return -1;
    if (a[col] < b[col]) return 1;
  }
  return 0;
}

type Condition =
  | { type: "eq"; col: keyof EmailRow; val: unknown }
  | { type: "inArray"; col: keyof EmailRow; vals: unknown[] }
  | { type: "isNull"; col: keyof EmailRow }
  | { type: "and"; args: Condition[] };

function matches(row: EmailRow, condition: Condition): boolean {
  switch (condition.type) {
    case "eq":
      return row[condition.col] === condition.val;
    case "inArray":
      return condition.vals.includes(row[condition.col]);
    case "isNull":
      return row[condition.col] === null;
    case "and":
      return condition.args.every((arg) => matches(row, arg));
    default:
      throw new Error(`Unsupported condition: ${JSON.stringify(condition)}`);
  }
}

export function emailRow(row: Partial<EmailRow> & { id: string }): EmailRow {
  return {
    externalId: `gmail-${row.id}`,
    userId: "user-id",
    threadId: "thread-1",
    subject: null,
    date: new Date("2024-01-15T00:00:00Z"),
    archivedAt: null,
    deletedAt: null,
    ...row,
  };
}

/**
 * Backs a mocked `db` with in-memory email rows, so tests assert on which rows
 * a query touches. The test file must mock `@/db`, `@/db/schema` (columns as
 * their property names) and `drizzle-orm` (operators as `{ type, ... }`).
 */
export function createFakeEmailDb(rows: EmailRow[]) {
  const activity: Array<Record<string, unknown>> = [];

  vi.mocked(db.select).mockReset().mockImplementation((() => ({
    from: () => ({
      where: (condition: Condition) => {
        const found = rows.filter((row) => matches(row, condition)).map((row) => ({ ...row }));
        return Object.assign(Promise.resolve(found), {
          orderBy: async (...order: Descending[]) => found.sort((a, b) => compare(a, b, order)),
        });
      },
    }),
  })) as any);

  vi.mocked(db.update).mockReset().mockImplementation((() => ({
    set: (values: Partial<EmailRow>) => ({
      where: (condition: Condition) => ({
        returning: async () => {
          const updated = rows.filter((row) => matches(row, condition));
          updated.forEach((row) => Object.assign(row, values));
          return updated.map((row) => ({ id: row.id }));
        },
      }),
    }),
  })) as any);

  vi.mocked(db.insert).mockReset().mockImplementation((() => ({
    values: async (entries: Array<Record<string, unknown>>) => {
      activity.push(...entries);
    },
  })) as any);

  return { rows, activity };
}
