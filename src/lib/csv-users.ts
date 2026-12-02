export type NewUserCsvRow = {
  email: string;
  fullName: string;
  universityId: string;
  role: string;
  password: string;
};

type ParsedCsvRow = { values: string[]; line: number };

/** Parse CSV including quoted commas, escaped quotes, and quoted line breaks. */
function parseCsv(input: string): ParsedCsvRow[] {
  const rows: ParsedCsvRow[] = [];
  let values: string[] = [];
  let value = "";
  let inQuotes = false;
  let afterQuote = false;
  let line = 1;
  let rowLine = 1;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          value += '"';
          i++;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        value += char;
        if (char === "\n") line++;
      }
      continue;
    }

    if (afterQuote && char !== "," && char !== "\n" && char !== "\r" && char !== " " && char !== "\t") {
      throw new Error(`Unexpected character after a quoted value on line ${line}.`);
    }

    if (char === '"' && value.trim().length === 0 && !afterQuote) {
      value = "";
      inQuotes = true;
    } else if (char === ",") {
      values.push(value.trim());
      value = "";
      afterQuote = false;
    } else if (char === "\n" || char === "\r") {
      values.push(value.trim());
      value = "";
      afterQuote = false;
      if (values.some((cell) => cell.length > 0)) rows.push({ values, line: rowLine });
      values = [];
      if (char === "\r" && input[i + 1] === "\n") i++;
      line++;
      rowLine = line;
    } else if (!afterQuote || (char !== " " && char !== "\t")) {
      value += char;
    }
  }

  if (inQuotes) throw new Error(`A quoted value was not closed (starting near line ${rowLine}).`);
  values.push(value.trim());
  if (values.some((cell) => cell.length > 0)) rows.push({ values, line: rowLine });
  return rows;
}

const REQUIRED_COLUMNS = ["email", "full_name", "university_id", "role", "password"] as const;

/** Convert the admin's five-column account CSV into the exact API payload. */
export function parseUserCsv(input: string): NewUserCsvRow[] {
  const rows = parseCsv(input.replace(/^\uFEFF/, ""));
  if (rows.length === 0) throw new Error("Enter at least one account row.");

  let columnIndexes = [0, 1, 2, 3, 4];
  const first = rows[0].values.map((cell) => cell.toLowerCase());
  const headerHits = REQUIRED_COLUMNS.filter((column) => first.includes(column)).length;

  if (headerHits > 0 && headerHits !== REQUIRED_COLUMNS.length) {
    throw new Error("The header must contain email, full_name, university_id, role, and password.");
  }
  if (headerHits === REQUIRED_COLUMNS.length) {
    columnIndexes = REQUIRED_COLUMNS.map((column) => first.indexOf(column));
    if (new Set(columnIndexes).size !== REQUIRED_COLUMNS.length) {
      throw new Error("Each CSV header column must appear exactly once.");
    }
    rows.shift();
  }

  if (rows.length === 0) throw new Error("The CSV contains a header but no account rows.");

  return rows.map(({ values, line }) => {
    if (values.length !== REQUIRED_COLUMNS.length) {
      throw new Error(`Line ${line} must contain exactly five columns: email, full name, university ID, role, password.`);
    }
    const cells = columnIndexes.map((index) => values[index] ?? "");
    return {
      email: cells[0].trim(),
      fullName: cells[1].trim(),
      universityId: cells[2].trim(),
      role: cells[3].trim().toLowerCase(),
      password: cells[4].trim(),
    };
  });
}
