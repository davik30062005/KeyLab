// Safe evaluator for VIA "showIf" expressions, e.g. "{id_a} != 0 && ({id_b} == 2 || !{id_c})".
// Grammar: or := and ('||' and)* ; and := cmp ('&&' cmp)* ; cmp := unary (op unary)* ; unary := '!' unary | '(' or ')' | number | {key}
const TOKEN = /\s*(\|\||&&|==|!=|<=|>=|[<>!()]|\d+|\{[^{}]+\})/y;

export function parse(source) {
  const tokens = [];
  const src = source.trim();
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < src.length) {
    const m = TOKEN.exec(src);
    if (!m) throw new Error(`Biểu thức không hợp lệ: ${source}`);
    tokens.push(m[1]);
  }
  let i = 0;
  const binary = (next, ops) => () => {
    let left = next();
    while (tokens[i] in ops) {
      const f = ops[tokens[i++]], a = left, b = next();
      left = (get) => f(a, b, get);
    }
    return left;
  };
  const num = (f) => (a, b, get) => Number(f(Number(a(get)), Number(b(get))));
  const unary = () => {
    const t = tokens[i++];
    if (t === "!") { const e = unary(); return (get) => Number(!e(get)); }
    if (t === "(") {
      const e = or();
      if (tokens[i++] !== ")") throw new Error(`Thiếu dấu ngoặc: ${source}`);
      return e;
    }
    if (t && /^\d/.test(t)) return () => Number(t);
    if (t && t[0] === "{") return (get) => get(t.slice(1, -1).trim());
    throw new Error(`Biểu thức không hợp lệ: ${source}`);
  };
  const rel = binary(unary, Object.assign(Object.create(null), {
    "<": num((a, b) => a < b), ">": num((a, b) => a > b), "<=": num((a, b) => a <= b), ">=": num((a, b) => a >= b),
  }));
  const eq = binary(rel, Object.assign(Object.create(null), { "==": num((a, b) => a === b), "!=": num((a, b) => a !== b) }));
  const and = binary(eq, Object.assign(Object.create(null), { "&&": (a, b, get) => (a(get) ? b(get) : 0) }));
  const or = binary(and, Object.assign(Object.create(null), { "||": (a, b, get) => a(get) || b(get) }));
  const tree = or();
  if (i !== tokens.length) throw new Error(`Biểu thức không hợp lệ: ${source}`);
  return tree;
}

// Unknown syntax or values the firmware did not return: show the control instead of hiding it.
export function visible(source, get) {
  if (!source) return true;
  try {
    return Boolean(parse(source)((key) => {
      const v = get(key);
      if (v === undefined) throw new Error(key);
      return v;
    }));
  } catch { return true; }
}
