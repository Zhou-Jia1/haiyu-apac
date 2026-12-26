const TDX_FUNCTION_CATALOG = {
  MA: { label: '简单均线', category: 'trend' },
  EMA: { label: '指数均线', category: 'trend' },
  EXPMA: { label: '指数均线别名', category: 'trend' },
  SMA: { label: '平滑均线', category: 'trend' },
  DMA: { label: '动态均线', category: 'trend' },
  WMA: { label: '加权均线', category: 'trend' },
  REF: { label: '历史引用', category: 'timing' },
  HHV: { label: '区间最高值', category: 'range' },
  HHVBARS: { label: '最高值距今周期数', category: 'range' },
  LLV: { label: '区间最低值', category: 'range' },
  LLVBARS: { label: '最低值距今周期数', category: 'range' },
  MAX: { label: '最大值', category: 'range' },
  MIN: { label: '最小值', category: 'range' },
  ABS: { label: '绝对值', category: 'math' },
  POW: { label: '幂运算', category: 'math' },
  SQRT: { label: '平方根', category: 'math' },
  LOG: { label: '常用对数', category: 'math' },
  LN: { label: '自然对数', category: 'math' },
  EXP: { label: '指数函数', category: 'math' },
  INTPART: { label: '取整数部分', category: 'math' },
  STD: { label: '标准差', category: 'volatility' },
  AVEDEV: { label: '平均绝对偏差', category: 'volatility' },
  SUM: { label: '求和', category: 'math' },
  COUNT: { label: '条件计数', category: 'timing' },
  EVERY: { label: '连续满足', category: 'timing' },
  EXIST: { label: '区间存在', category: 'timing' },
  FILTER: { label: '信号过滤', category: 'signal' },
  BARSLAST: { label: '上次满足到当前周期数', category: 'timing' },
  BARSLASTCOUNT: { label: '连续满足次数', category: 'timing' },
  LAST: { label: '区间持续满足', category: 'timing' },
  BARSCOUNT: { label: '累计K线数', category: 'timing' },
  CURRBARSCOUNT: { label: '距离最后一根K线', category: 'timing' },
  CROSS: { label: '上穿', category: 'signal' },
  LONGCROSS: { label: '长周期上穿', category: 'signal' },
  BETWEEN: { label: '区间判断', category: 'logic' },
  VALUEWHEN: { label: '条件取值', category: 'logic' },
  CONST: { label: '取末值常数', category: 'logic' },
  IF: { label: '条件分支', category: 'logic' },
  IFF: { label: '条件分支', category: 'logic' },
  IFN: { label: '反向条件分支', category: 'logic' },
  AND: { label: '逻辑与', category: 'logic' },
  OR: { label: '逻辑或', category: 'logic' },
  NOT: { label: '逻辑非', category: 'logic' },
  MACD: { label: 'MACD', category: 'oscillator' },
  KDJ: { label: 'KDJ', category: 'oscillator' },
  RSI: { label: 'RSI', category: 'oscillator' },
  WR: { label: '威廉指标', category: 'oscillator' },
  WMSR: { label: '威廉指标别名', category: 'oscillator' },
  TR: { label: '真实波幅', category: 'volatility' },
  ATR: { label: '平均真实波幅', category: 'volatility' },
  BIAS: { label: '乖离率', category: 'oscillator' },
  ROC: { label: '变动率', category: 'oscillator' },
  MTM: { label: '动量', category: 'oscillator' },
  CCI: { label: '顺势指标', category: 'oscillator' },
  BOLL: { label: '布林带', category: 'volatility' },
  FINANCE: { label: '财务数据函数', category: 'context' },
  DYNAINFO: { label: '动态行情函数', category: 'context' },
  CODELIKE: { label: '代码模糊匹配', category: 'context' },
  NAMELIKE: { label: '名称模糊匹配', category: 'context' },
  INBLOCK: { label: '所属板块判断', category: 'context' },
  DRAWTEXT: { label: '文字标注', category: 'drawing' },
  DRAWTEXT_FIX: { label: '固定文字标注', category: 'drawing' },
  DRAWICON: { label: '图标标注', category: 'drawing' },
  DRAWLINE: { label: '线段绘制', category: 'drawing' },
  STICKLINE: { label: '柱线绘制', category: 'drawing' },
  COLORSTICK: { label: '彩色柱线', category: 'drawing' }
};

const TDX_VARIABLE_ALIASES = {
  CLOSE: 'C',
  OPEN: 'O',
  HIGH: 'H',
  LOW: 'L',
  VOL: 'V',
  VOLUME: 'V',
  AMOUNT: 'AMO',
  AMO: 'AMO',
  TURNOVER: 'TURN',
  HSL: 'TURN',
  DATEVALUE: 'DATE'
};

const TDX_VARIABLE_LABELS = {
  C: '收盘价',
  O: '开盘价',
  H: '最高价',
  L: '最低价',
  V: '成交量',
  AMO: '成交额',
  TURN: '换手率',
  DATE: '交易日期',
  CAPITAL: '流通股本',
  HYBLOCK: '所属行业',
  DYBLOCK: '所属地域'
};

const TDX_OUTPUT_HINTS = new Set(['XG', '选股', '选股条件', '条件选股']);
const TDX_OPERATOR_WORDS = new Set(['AND', 'OR', 'NOT']);

function normalizeModeHint(modeHint = '') {
  const value = normalizeText(modeHint).toLowerCase();
  return ['cn', 'hk', 'jp', 'kr', 'fusion'].includes(value) ? value : 'fusion';
}

function normalizeText(value = '') {
  return String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function stripTdxComments(source = '') {
  let text = normalizeText(source);
  let prev = '';
  while (prev !== text) {
    prev = text;
    text = text.replace(/\{[^{}]*\}/g, ' ');
  }
  text = text.replace(/\/\/.*$/gm, ' ');
  return text;
}

function isIdentifierStart(ch = '') {
  return /[A-Za-z_\u4E00-\u9FFF]/.test(ch);
}

function isIdentifierPart(ch = '') {
  return /[A-Za-z0-9_.\u4E00-\u9FFF]/.test(ch);
}

function tokenizeTdxFormula(source = '') {
  const text = stripTdxComments(source);
  const tokens = [];
  let index = 0;

  while (index < text.length) {
    const ch = text[index];
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }

    const two = text.slice(index, index + 2);
    if ([':=', '>=', '<=', '<>', '!=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'operator', value: two, index });
      index += 2;
      continue;
    }

    if (ch === '\'' || ch === '"') {
      const quote = ch;
      let value = '';
      let cursor = index + 1;
      while (cursor < text.length) {
        const next = text[cursor];
        if (next === '\\' && cursor + 1 < text.length) {
          value += text[cursor + 1];
          cursor += 2;
          continue;
        }
        if (next === quote) break;
        value += next;
        cursor += 1;
      }
      tokens.push({ type: 'string', value, index });
      index = cursor < text.length ? cursor + 1 : text.length;
      continue;
    }

    if (/\d/.test(ch) || (ch === '.' && /\d/.test(text[index + 1] || ''))) {
      let cursor = index + 1;
      while (cursor < text.length && /[\d.]/.test(text[cursor])) cursor += 1;
      tokens.push({ type: 'number', value: text.slice(index, cursor), index });
      index = cursor;
      continue;
    }

    if (isIdentifierStart(ch)) {
      let cursor = index + 1;
      while (cursor < text.length && isIdentifierPart(text[cursor])) cursor += 1;
      const raw = text.slice(index, cursor);
      const upper = raw.toUpperCase();
      if (TDX_OPERATOR_WORDS.has(upper)) {
        tokens.push({ type: 'operator', value: upper, raw, index });
      } else {
        tokens.push({ type: 'identifier', value: upper, raw, index });
      }
      index = cursor;
      continue;
    }

    if ('+-*/%=><(),;:'.includes(ch)) {
      const type = '(),;'.includes(ch) ? 'punct' : 'operator';
      tokens.push({ type, value: ch, index });
      index += 1;
      continue;
    }

    tokens.push({ type: 'unknown', value: ch, index });
    index += 1;
  }

  tokens.push({ type: 'eof', value: '(eof)', index: text.length });
  return tokens;
}

function createCursor(tokens = []) {
  let position = 0;
  return {
    peek(offset = 0) {
      return tokens[Math.min(position + offset, tokens.length - 1)];
    },
    next() {
      const token = tokens[Math.min(position, tokens.length - 1)];
      position = Math.min(position + 1, tokens.length - 1);
      return token;
    },
    eof() {
      return this.peek().type === 'eof';
    }
  };
}

function precedenceOf(token) {
  if (!token || token.type !== 'operator') return 0;
  const op = token.value.toUpperCase();
  if (op === 'OR' || op === '||') return 1;
  if (op === 'AND' || op === '&&') return 2;
  if (['=', '==', '<>', '!=', '>', '<', '>=', '<='].includes(op)) return 3;
  if (op === '+' || op === '-') return 4;
  if (op === '*' || op === '/' || op === '%') return 5;
  return 0;
}

function parseTdxFormula(source = '') {
  const cleaned = stripTdxComments(source);
  const tokens = tokenizeTdxFormula(cleaned);
  const cursor = createCursor(tokens);
  const errors = [];

  function parseExpression(minPrec = 0) {
    let left = parseUnary();
    while (true) {
      const token = cursor.peek();
      const prec = precedenceOf(token);
      if (!prec || prec <= minPrec) break;
      cursor.next();
      const right = parseExpression(prec);
      left = { type: 'BinaryExpression', operator: token.value, left, right };
    }
    return left;
  }

  function parseUnary() {
    const token = cursor.peek();
    if (token.type === 'operator' && ['+', '-', 'NOT', '!'].includes(token.value.toUpperCase())) {
      cursor.next();
      return {
        type: 'UnaryExpression',
        operator: token.value,
        argument: parseUnary()
      };
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const token = cursor.next();
    if (token.type === 'number') {
      return { type: 'Literal', value: Number(token.value), raw: token.value };
    }
    if (token.type === 'string') {
      return { type: 'Literal', value: token.value, raw: token.value, valueType: 'string' };
    }
    if (token.type === 'identifier') {
      const identifier = {
        type: 'Identifier',
        name: token.value,
        raw: token.raw || token.value,
        canonical: TDX_VARIABLE_ALIASES[token.value] || token.value
      };
      if (cursor.peek().value === '(') {
        cursor.next();
        const args = [];
        while (!cursor.eof() && cursor.peek().value !== ')') {
          args.push(parseExpression(0));
          if (cursor.peek().value === ',') cursor.next();
          else break;
        }
        if (cursor.peek().value === ')') cursor.next();
        else errors.push(`函数 ${identifier.raw} 缺少右括号`);
        return {
          type: 'CallExpression',
          callee: identifier,
          arguments: args
        };
      }
      return identifier;
    }
    if (token.value === '(') {
      const expr = parseExpression(0);
      if (cursor.peek().value === ')') cursor.next();
      else errors.push('表达式缺少右括号');
      return expr;
    }
    errors.push(`无法识别的语法片段：${token.value}`);
    return { type: 'Unknown', token: token.value };
  }

  function parseStatement() {
    const first = cursor.peek();
    const second = cursor.peek(1);
    if (first.type === 'identifier' && second.type === 'operator' && [':=', ':'].includes(second.value)) {
      const target = cursor.next();
      const op = cursor.next();
      const expr = parseExpression(0);
      return {
        type: op.value === ':=' ? 'AssignmentStatement' : 'OutputStatement',
        target: target.value,
        targetRaw: target.raw || target.value,
        expression: expr
      };
    }
    return {
      type: 'ExpressionStatement',
      expression: parseExpression(0)
    };
  }

  const statements = [];
  while (!cursor.eof()) {
    if (cursor.peek().value === ';') {
      cursor.next();
      continue;
    }
    const statement = parseStatement();
    statements.push(statement);
    if (cursor.peek().value === ';') cursor.next();
    if (cursor.peek().type === 'unknown') {
      errors.push(`未知字符：${cursor.peek().value}`);
      cursor.next();
    }
  }

  const summary = summarizeTdxFormula(statements);
  return {
    source: normalizeText(source),
    cleaned,
    statementCount: statements.length,
    statements,
    errors,
    ...summary
  };
}

function walkNode(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  if (node.type === 'BinaryExpression') {
    walkNode(node.left, visitor);
    walkNode(node.right, visitor);
    return;
  }
  if (node.type === 'UnaryExpression') {
    walkNode(node.argument, visitor);
    return;
  }
  if (node.type === 'CallExpression') {
    walkNode(node.callee, visitor);
    (node.arguments || []).forEach(arg => walkNode(arg, visitor));
  }
}

function summarizeTdxFormula(statements = []) {
  const functions = new Map();
  const variables = new Map();
  const outputs = [];
  const assignments = [];
  const categories = new Set();

  statements.forEach(statement => {
    if (statement.type === 'OutputStatement') outputs.push(statement.targetRaw || statement.target);
    if (statement.type === 'AssignmentStatement') assignments.push(statement.targetRaw || statement.target);
    const root = statement.expression || statement;
    walkNode(root, node => {
      if (node.type === 'CallExpression') {
        const fn = String(node.callee?.name || '').toUpperCase();
        const meta = TDX_FUNCTION_CATALOG[fn];
        functions.set(fn, {
          name: fn,
          label: meta?.label || fn,
          category: meta?.category || 'custom',
          count: Number(functions.get(fn)?.count || 0) + 1
        });
        if (meta?.category) categories.add(meta.category);
        return;
      }
      if (node.type === 'Identifier') {
        const canonical = String(node.canonical || node.name || '').toUpperCase();
        const label = TDX_VARIABLE_LABELS[canonical];
        if (!TDX_FUNCTION_CATALOG[canonical] && label) {
          variables.set(canonical, {
            name: canonical,
            label,
            count: Number(variables.get(canonical)?.count || 0) + 1
          });
        }
      }
    });
  });

  const formulaType = outputs.some(name => TDX_OUTPUT_HINTS.has(String(name || '').toUpperCase()))
    ? 'screener'
    : (categories.has('drawing') || outputs.length > 0 ? 'indicator' : 'expression');

  const explanation = [];
  if (outputs.length) explanation.push(`输出 ${outputs.length} 个结果字段：${outputs.slice(0, 6).join('、')}`);
  if (assignments.length) explanation.push(`中间变量 ${assignments.length} 个：${assignments.slice(0, 6).join('、')}`);
  if (functions.size) explanation.push(`核心函数：${Array.from(functions.values()).slice(0, 8).map(item => item.name).join('、')}`);
  if (variables.size) explanation.push(`依赖行情字段：${Array.from(variables.values()).map(item => `${item.label}(${item.name})`).join('、')}`);

  return {
    formulaType,
    outputs,
    assignments,
    functions: Array.from(functions.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    variables: Array.from(variables.values()).sort((a, b) => a.name.localeCompare(b.name)),
    categories: Array.from(categories.values()),
    explanation
  };
}

function parseTongdaxinSymbol(raw = '', modeHint = '') {
  const hint = normalizeModeHint(modeHint);
  const input = normalizeText(raw).toUpperCase().replace(/\s+/g, '');
  if (!input) {
    return {
      input: raw,
      accepted: false,
      market: hint,
      normalized: '',
      vendor: 'tdx'
    };
  }

  const explicitMatch = input.match(/^(SH|SZ|BJ|HK|JP|T|KR|KS|KQ)[.#]?([A-Z0-9]+)$/);
  const token = explicitMatch ? explicitMatch[2] : input;
  const prefix = explicitMatch ? explicitMatch[1] : '';

  if ((prefix === 'SH' || prefix === 'SZ' || prefix === 'BJ') && /^\d{6}$/.test(token)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'cn',
      exchange: prefix,
      normalized: token,
      kind: ['999999', '399001', '399006'].includes(token) ? 'index' : 'equity'
    };
  }
  if (prefix === 'HK' && /^\d{1,5}$/.test(token)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'hk',
      exchange: 'HK',
      normalized: `${token.padStart(4, '0')}.HK`,
      kind: token === 'HSI' ? 'index' : 'equity'
    };
  }
  if ((prefix === 'JP' || prefix === 'T') && /^\d{4}$/.test(token)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'jp',
      exchange: 'JP',
      normalized: `${token}.T`,
      kind: 'equity'
    };
  }
  if ((prefix === 'KR' || prefix === 'KS' || prefix === 'KQ') && /^\d{6}$/.test(token)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'kr',
      exchange: prefix === 'KQ' ? 'KQ' : 'KS',
      normalized: `${token}.${prefix === 'KQ' ? 'KQ' : 'KS'}`,
      kind: 'equity'
    };
  }

  if (hint === 'kr' && /^\d{6}$/.test(input)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'kr',
      exchange: 'KS',
      normalized: `${input}.KS`,
      kind: 'equity'
    };
  }
  if (/^\d{6}$/.test(input)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'cn',
      exchange: input.startsWith('6') || input.startsWith('9') ? 'SH' : 'SZ',
      normalized: input,
      kind: ['999999', '399001', '399006'].includes(input) ? 'index' : 'equity'
    };
  }
  if (hint === 'jp' && /^\d{4}$/.test(input)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'jp',
      exchange: 'JP',
      normalized: `${input}.T`,
      kind: 'equity'
    };
  }
  if ((hint === 'hk' && /^\d{1,5}$/.test(input)) || /^\d{1,5}\.HK$/.test(input) || /^\d{1,5}$/.test(input)) {
    const code = input.replace(/\.HK$/, '');
    if (!/^\d{1,5}$/.test(code)) {
      return { input: raw, accepted: false, normalized: input, market: 'hk', vendor: 'tdx' };
    }
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'hk',
      exchange: 'HK',
      normalized: `${code.padStart(4, '0')}.HK`,
      kind: 'equity'
    };
  }
  if (/^\d{4}\.T$/.test(input)) {
    const code = input.replace(/\.T$/, '');
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'jp',
      exchange: 'JP',
      normalized: `${code}.T`,
      kind: 'equity'
    };
  }
  if (/^\d{6}\.(KS|KQ)$/.test(input)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'kr',
      exchange: input.endsWith('.KQ') ? 'KQ' : 'KS',
      normalized: input,
      kind: 'equity'
    };
  }
  if (['^HSI', 'HSI', 'HKHSI'].includes(input)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'hk',
      exchange: 'HK',
      normalized: '^HSI',
      kind: 'index'
    };
  }
  if (['999999', 'SH999999'].includes(input)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'cn',
      exchange: 'SH',
      normalized: '999999',
      kind: 'index'
    };
  }
  if (['399001', 'SZ399001'].includes(input)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'cn',
      exchange: 'SZ',
      normalized: '399001',
      kind: 'index'
    };
  }
  if (['399006', 'SZ399006'].includes(input)) {
    return {
      input: raw,
      accepted: true,
      vendor: 'tdx',
      market: 'cn',
      exchange: 'SZ',
      normalized: '399006',
      kind: 'index'
    };
  }

  return {
    input: raw,
    accepted: false,
    vendor: 'tdx',
    market: hint,
    normalized: input,
    kind: 'unknown'
  };
}

function extractTongdaxinSymbols(text = '') {
  const raw = normalizeText(text).toUpperCase();
  const seen = new Set();
  const matches = [];
  const regex = /\b(?:SH|SZ|BJ|HK|JP|T|KR|KS|KQ)[.#]?[A-Z0-9]{3,10}\b|\b(?:\d{6}\.(?:KS|KQ)|\d{1,5}\.HK|\d{4}\.T|(?:[03689]\d{5}|4\d{5}))\b|\^(?:HSI|N225|KS11|KQ11)\b/g;
  for (const match of raw.match(regex) || []) {
    const parsed = parseTongdaxinSymbol(match);
    if (!parsed.accepted) continue;
    const key = `${parsed.market}:${parsed.normalized}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push(parsed);
  }
  return matches;
}

function looksLikeSingleSymbolInput(text = '', symbol = null) {
  if (!symbol?.accepted) return false;
  const compact = normalizeText(text).toUpperCase().replace(/\s+/g, '');
  return [
    compact === symbol.normalized,
    compact === symbol.input,
    compact === `${symbol.exchange || ''}${symbol.normalized}`.replace('.', ''),
    compact === `${symbol.exchange || ''}${symbol.normalized}`
  ].some(Boolean);
}

function hasFormulaLexicon(text = '') {
  const source = normalizeText(text).toUpperCase();
  if (!source) return false;
  if (/:=/.test(source)) return true;
  if (/\b[A-Z_\u4E00-\u9FFF][A-Z0-9_\u4E00-\u9FFF]*\s*:/.test(source)) return true;
  if (/\b(?:MA|EMA|EXPMA|SMA|DMA|WMA|REF|HHV|HHVBARS|LLV|LLVBARS|COUNT|EVERY|EXIST|FILTER|BARSLAST|BARSLASTCOUNT|LAST|BARSCOUNT|CURRBARSCOUNT|CROSS|LONGCROSS|BETWEEN|VALUEWHEN|CONST|IF|IFF|IFN|MACD|KDJ|RSI|WR|WMSR|TR|ATR|BIAS|ROC|MTM|CCI|BOLL|FINANCE|DYNAINFO|CODELIKE|NAMELIKE|INBLOCK|DRAWTEXT|DRAWTEXT_FIX|DRAWICON|DRAWLINE|STICKLINE|COLORSTICK)\s*\(/.test(source)) return true;
  if (/[><=]/.test(source) && /\b(?:CLOSE|OPEN|HIGH|LOW|VOL|VOLUME|AMOUNT|TURNOVER|C|O|H|L|V|AMO|TURN|CAPITAL|HYBLOCK|DYBLOCK)\b/.test(source)) return true;
  if (/\b(?:AND|OR|NOT)\b/.test(source) && /\b(?:CLOSE|OPEN|HIGH|LOW|VOL|VOLUME|AMOUNT|TURNOVER|C|O|H|L|V|AMO|TURN|CAPITAL|HYBLOCK|DYBLOCK)\b/.test(source)) return true;
  return false;
}

function isSubstantiveTdxFormula(formula = null, sourceText = '') {
  if (!hasFormulaLexicon(sourceText)) return false;
  if (!formula || !Array.isArray(formula.statements) || !formula.statements.length) return false;
  if (formula.statements.some(statement => statement.type !== 'ExpressionStatement')) return true;
  if (formula.statements.length > 1) return true;
  const expression = formula.statements[0]?.expression;
  return expression?.type && !['Identifier', 'Literal'].includes(expression.type);
}

function parseTongdaxinLanguage(input = '', modeHint = '') {
  const text = normalizeText(input);
  const symbol = parseTongdaxinSymbol(text, modeHint);
  const formula = parseTdxFormula(text);
  const symbols = extractTongdaxinSymbols(text);
  const isFormula = !looksLikeSingleSymbolInput(text, symbol) && isSubstantiveTdxFormula(formula, text);
  const kind = isFormula ? 'formula' : (symbol.accepted ? 'symbol' : 'text');
  return {
    input: text,
    kind,
    symbol: symbol.accepted ? symbol : null,
    symbols,
    formula: isFormula ? formula : null,
    summary: buildTongdaxinSummary({ kind, symbol, symbols, formula })
  };
}

function buildTongdaxinSummary({ kind, symbol, symbols = [], formula } = {}) {
  if (kind === 'symbol' && symbol) {
    return {
      headline: `识别为 ${symbol.market.toUpperCase()} 市场 ${symbol.kind === 'index' ? '指数' : '标的'}`,
      details: [`输入 ${symbol.input} 已归一化为 ${symbol.normalized}`]
    };
  }

  if (kind === 'formula' && formula) {
    const details = [];
    if (formula.formulaType === 'screener') details.push('这是条件选股/选股信号公式。');
    else if (formula.formulaType === 'indicator') details.push('这是指标/画线公式。');
    else details.push('这是表达式或辅助变量公式。');
    details.push(...formula.explanation);
    if (symbols.length) details.push(`文本里还识别出 ${symbols.length} 个通达信代码：${symbols.map(item => item.normalized).join('、')}`);
    return {
      headline: `识别为通达信${formula.formulaType === 'screener' ? '选股' : (formula.formulaType === 'indicator' ? '指标' : '表达式')}公式`,
      details
    };
  }

  return {
    headline: '未识别为标准通达信代码或完整公式',
    details: symbols.length ? [`但识别到了 ${symbols.length} 个可能的通达信代码。`] : []
  };
}

module.exports = {
  parseTongdaxinSymbol,
  parseTdxFormula,
  parseTongdaxinLanguage,
  extractTongdaxinSymbols,
  normalizeText,
  stripTdxComments
};
