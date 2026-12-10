import { type Birthday, type BirthdayInput, HttpError } from "./model";

type BirthdayRow = {
  id: string;
  name: string;
  month: number;
  day: number;
  year: number | null;
  visible: number;
  created_at: number;
};

const toBirthday = (r: BirthdayRow): Birthday => ({
  id: r.id,
  name: r.name,
  month: r.month,
  day: r.day,
  year: r.year,
  visible: r.visible === 1,
});

// いろいろな人の誕生日。毎年その日にカレンダーへ表示する（表示するかは 1 人ずつ切り替えられる）
export class BirthdayStore {
  constructor(private sql: SqlStorage) {}

  static migrate(sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE birthdays (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        month INTEGER NOT NULL,
        day INTEGER NOT NULL,
        year INTEGER,
        visible INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      )
    `);
  }

  list(): Birthday[] {
    return this.sql
      .exec<BirthdayRow>("SELECT * FROM birthdays ORDER BY month, day, name")
      .toArray()
      .map(toBirthday);
  }

  private get(id: string): Birthday {
    const row = this.sql.exec<BirthdayRow>("SELECT * FROM birthdays WHERE id = ?", id).toArray()[0];
    if (!row) throw new HttpError(404, "誕生日が見つかりません");
    return toBirthday(row);
  }

  add(input: BirthdayInput): Birthday {
    const id = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO birthdays (id, name, month, day, year, visible, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, input.name, input.month, input.day, input.year, input.visible ? 1 : 0, Date.now(),
    );
    return this.get(id);
  }

  update(id: string, patch: Partial<BirthdayInput>): Birthday {
    const next = { ...this.get(id), ...patch };
    this.sql.exec(
      "UPDATE birthdays SET name = ?, month = ?, day = ?, year = ?, visible = ? WHERE id = ?",
      next.name, next.month, next.day, next.year, next.visible ? 1 : 0, id,
    );
    return this.get(id);
  }

  remove(id: string) {
    if (this.sql.exec("DELETE FROM birthdays WHERE id = ?", id).rowsWritten === 0) {
      throw new HttpError(404, "誕生日が見つかりません");
    }
  }
}
