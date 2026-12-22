import { vi } from "vitest";
import { db } from "@/db";

export interface EmailRow {
  id: string;
  externalId: string;
  userId: string;
  threadId: string;
  archivedAt: Date | null;
  deletedAt: Date | null;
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
      where: async (condition: Condition) =>
        rows.filter((row) => matches(row, condition)).map((row) => ({ ...row })),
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
