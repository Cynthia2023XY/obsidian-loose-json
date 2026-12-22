import {DataError, errorDiagnostic, type Diagnostic} from '../i18n';
import {detect, structureRange} from './candidates';
import {blockBody, codeBlocks, proseRanges, type CodeBlock, type Range} from './markdown';
import {decodeString, IDENTIFIER, keyName, layout, parseData, tokenize, type DataNode} from './syntax';

/** 用户可配置的排版与转换行为 */
export interface Options {indent: string; compactArrays: boolean; allowInnerJson5: boolean; maxBytes: number}
/** 预览和应用共享的文本修改项 */
export interface Change extends Range {before: string; after: string; label: string; warning?: string; warningCode?: Diagnostic; location?: Diagnostic}
/** 扫描结果，区分修改项与跳过诊断 */
export interface Plan {changes: Change[]; skipped: Diagnostic[]}
/** 首版默认保持每项数组换行、严格识别内部字符串化 JSON */
export const DEFAULT_OPTIONS: Options = {indent: '  ', compactArrays: false, allowInnerJson5: false, maxBytes: 1024 * 1024};

/** 识别日志中的完整可信片段，损坏片段仅在显式目标中允许排版 */
export function fragmentPlan(source: string, options = DEFAULT_OPTIONS, loose = false): Plan {
  // 已识别结果及非片段文本中的引号保护状态。
  const plan: Plan = {changes: [], skipped: []};
  // 当前字符串的引号类型。
  let quote = '';
  // 逐字符扫描的当前位置。
  for (let i = 0; i < source.length; i++) {
    // 当前字符，用于推进字符串和结构状态。
    const char = source[i];
    if (quote) {
      if (char === '\\') i++;
      else if (char === quote || char === '\n') quote = '';
      continue;
    }
    // 普通文字里的引号保护；单词中的撇号不启动字符串状态。
    if (char === '"' || (char === "'" && !/\w/.test(source[i - 1] ?? ''))) {quote = char; continue;}
    if (char !== '{' && char !== '[') continue;
    // 当前最外层结构的合法结束位置，无法确定时不修改。
    const range = structureRange(source, i);
    // 宽松目标允许保留未闭合结构，全文扫描仍要求完整范围。
    const end = range.complete || loose ? range.end : -1;
    if (end < 0) {
      plan.skipped.push({code: 'diagnostic.at', params: {location: String(i + 1)}, cause: {code: 'error.truncated'}});
      // 只在明确的新日志记录处恢复，避免修改截断外层中的嵌套对象。
      const nextRecord = source.slice(i + 1).match(/\n\s*(?:\d{4}|\d{2})-\d{2}-\d{2}[. T]\d{2}:/);
      if (!nextRecord || nextRecord.index === undefined) break;
      i += nextRecord.index + 1;
      continue;
    }
    // 候选范围内尚未修改的原文。
    const before = source.slice(i, end);
    // 当前片段是否通过数据语法校验。
    let valid = false;
    try {parseData(before); valid = true;} catch { /* 损坏对象仅供显式宽松预览。 */ }
    // 损坏片段是否仍具有对象属性结构。
    const jsonLike = char === '{' ? tokenize(before, loose).some(token => token.raw === ':') : !range.complete && /^\[\s*(?:[\d+\-.]|true\b|false\b|null\b|["'])/.test(before);
    if (!valid && (!loose || !jsonLike)) {
      // 日志等级及线程名是普通文本，不作为损坏 JSON 报警。
      if (jsonLike) plan.skipped.push({code: 'warning.invalid', params: {offset: i + 1}});
      i = end - 1; continue;
    }
    try {
      // 保留数据含义的目标文本。
      const after = layout(before, options.indent, options.compactArrays, loose && !range.complete);
      if (before !== after) plan.changes.push({from: i, to: end, before, after, label: `字符 ${i + 1}`, warning: valid ? undefined : '仅改善排版，语法仍可能无效', warningCode: valid ? undefined : {code: 'warning.partial'}, location: {code: 'location.offset', params: {offset: i + 1}}});
    } catch (error) {plan.skipped.push({code: 'diagnostic.at', params: {location: String(i + 1)}, cause: errorDiagnostic(error)});}
    i = end - 1;
  }
  return plan;
}

/** 按钮只重排日志字段内未经解码的数据，普通代码块沿用片段排版 */
export function blockButtonPlan(source: string, options = DEFAULT_OPTIONS): Plan {
  // 已有的日志识别器同时定位原文和解码后才合法的数据。
  const found = detect(source, false, true);
  // 引号字段命中时保护整段日志，普通片段仍按原有规则处理。
  const quoted = found.candidates.filter(candidate => candidate.insertCopy);
  if (!quoted.length) return fragmentPlan(source, options, true);
  // 原地排版结果仅覆盖 JSON 正文。
  const plan: Plan = {changes: [], skipped: []};
  for (const candidate of quoted) {
    // 保留引号和它们以内、JSON 以外的原始空白。
    const inner = candidate.source.slice(1, -1);
    if (inner.trim() !== candidate.parsed) {
      plan.skipped.push({code: 'diagnostic.at', params: {location: String(candidate.from + 1)}, cause: {code: 'error.encodedLogField'}});
      continue;
    }
    // 排版器校验前后 token 一致，不对内部字符串重新编码。
    const after = layout(candidate.parsed, options.indent, options.compactArrays);
    if (after === candidate.parsed) continue;
    // 源范围从 JSON 开始处计数，排除外层引号及空白。
    const from = candidate.from + 1 + inner.indexOf(candidate.parsed);
    plan.changes.push({from, to: from + candidate.parsed.length, before: candidate.parsed, after, label: candidate.label});
  }
  return plan;
}

/** 将按钮修改映射回源行，只为新增换行补上容器前缀 */
export function applyBlockButtonChanges(body: string, block: CodeBlock, changes: Change[]): string {
  // 源行保留原前缀和实际换行，裸行使用解析代码块时的换行风格。
  const rows = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  // 每行在裸代码块和原文中的正文起点。
  const positions: {plain: number; original: number}[] = [];
  // 分别累计裸代码和原文的行起点。
  let plain = 0;
  // 原文偏移包含容器前缀。
  let original = 0;
  for (const row of rows) {
    // 引用或列表中没有前缀的空行保留原样。
    const length = row.replace(/\r?\n$/, '').length;
    // 裸代码块剥掉的前缀或纯空白。
    const prefixLength = row.startsWith(block.prefix) ? block.prefix.length : length;
    positions.push({plain, original: original + prefixLength});
    plain += length - prefixLength + block.eol.length;
    original += row.length;
  }
  // 已按源位置顺序处理的行索引。
  let line = 0;
  // 把 JSON 正文中的偏移定位到同一行的 Markdown 原文位置。
  const originalOffset = (offset: number): number => {
    while (line + 1 < positions.length && positions[line + 1].plain <= offset) line++;
    return positions[line].original + offset - positions[line].plain;
  };
  return applyChanges(body, [...changes].sort((a, b) => a.from - b.from).map(change => {
    // 正文范围以外的任何字符都从原文保留。
    const from = originalOffset(change.from);
    // 结束位置在包含容器前缀的源代码块中。
    const to = originalOffset(change.to);
    return {...change, from, to, before: body.slice(from, to), after: change.after.split(/\r?\n/).join(block.eol + block.prefix)};
  }));
}

/** 仅替换已确认的范围，拒绝过期预览和重叠修改 */
export function applyChanges(source: string, changes: Change[]): string {
  // 顺序拼接一次，避免大量日志修改反复复制整篇文档。
  const sorted = [...changes].sort((a, b) => a.from - b.from);
  // 用于一次拼接结果的原文与修改片段。
  const pieces: string[] = [];
  // 已处理片段的源边界，防止修改范围重叠。
  let boundary = 0;
  // 每项已经过用户选择的修改都须独立核验原范围。
  for (const change of sorted) {
    if (change.from < boundary || change.to > source.length || change.from > change.to || source.slice(change.from, change.to) !== change.before) throw new DataError('error.stale');
    pieces.push(source.slice(boundary, change.from), change.after);
    boundary = change.to;
  }
  pieces.push(source.slice(boundary));
  return pieces.join('');
}

/** 规划文档修改，保护非 JSON 内容及不支持的 Markdown 容器 */
export function documentPlan(source: string, options = DEFAULT_OPTIONS): Plan {
  // 超限输入不进入扫描器，所有算法也在独立工作线程执行。
  if (new TextEncoder().encode(source).length > options.maxBytes) throw new DataError('error.limit');
  // 文档中已经可靠定位的 fenced 代码块。
  const blocks = codeBlocks(source);
  // 行起点只计算一次，大量日志片段不反复切分整篇前缀。
  const lineStarts = [0];
  // 每个换行之后的位置就是下一条日志行的起点。
  for (let position = 0; position < source.length; position++) if (source[position] === '\n') lineStarts.push(position + 1);
  // 二分查找候选所在行，不复制外围日志文本。
  const lineNumber = (position: number): number => {
    // 尚未排除的第一行索引。
    let low = 0;
    // 尚未排除范围之后的行索引。
    let high = lineStarts.length;
    while (low < high) {
      // 本轮二分的中间行索引。
      const middle = Math.floor((low + high) / 2);
      if (lineStarts[middle] <= position) low = middle + 1; else high = middle;
    }
    return low;
  };
  // 本次处理的结果，用于后续应用或验收。
  const result: Plan = {changes: [], skipped: []};
  // 当前操作所属的真实代码块。
  for (const block of blocks) {
    if (!['json', ''].includes(block.language)) continue;
    if (!block.supported) {result.skipped.push({code: 'diagnostic.at', params: {location: String(block.line + 1)}, cause: {code: 'error.container'}}); continue;}
    // 按源位置规划的修改候选与跳过原因。
    const plan = fragmentPlan(block.content, options);
    result.skipped.push(...plan.skipped.map(message => ({code: 'diagnostic.at', params: {location: String(block.line + 1)}, cause: message})));
    if (plan.changes.length) {
      // 保留数据含义的目标文本。
      const after = blockBody(block, applyChanges(block.content, plan.changes));
      result.changes.push({from: block.bodyFrom, to: block.bodyTo, before: source.slice(block.bodyFrom, block.bodyTo), after, label: `第 ${block.line + 1} 行代码块`, location: {code: 'location.line', params: {line: block.line + 1}}});
    }
  }
  // 当前允许处理的源范围。
  for (const range of proseRanges(source, blocks)) {
    // 按源位置规划的修改候选与跳过原因。
    const plan = fragmentPlan(source.slice(range.from, range.to), options);
    result.changes.push(...plan.changes.map(change => ({...change, from: range.from + change.from, to: range.from + change.to, label: `第 ${lineNumber(range.from + change.from)} 行日志`, location: {code: 'location.line', params: {line: lineNumber(range.from + change.from)}}})));
    result.skipped.push(...plan.skipped);
  }
  result.changes.sort((a, b) => a.from - b.from);
  return result;
}

/** 生成可粘贴到 JavaScript 表达式位置的单引号字符串 */
function singleQuote(value: string): string {
  return "'" + JSON.stringify(value).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'").replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + "'";
}

/** 生成 JS 字面量，保留原数值 token、字段顺序和重复属性 */
export function javascriptLiteral(source: string, options = DEFAULT_OPTIONS): {text: string; warnings: string[]} {
  // 解析器只接受对象/数组，字符串仅用于值转换。
  const root = parseData(source);
  if (!['object', 'array'].includes(root.kind)) throw new DataError('error.literal');
  // 保持原始数值 token 的字段与字符串修改。
  const edits: Change[] = [];
  // 需要向用户说明的类型或求值风险。
  const warnings: string[] = [];
  // 按源范围遍历字段，保留重复字段与数组索引。
  const visit = (node: DataNode): void => {
    if (node.kind === 'string') edits.push({from: node.start, to: node.end, before: node.raw, after: singleQuote(decodeString(node.raw)), label: '字符串'});
    if (node.kind === 'atom' && NUMBER_UNSAFE.test(node.raw)) warnings.push('超大整数文本已保留，但 JS Number 求值可能损失精度；需要时在源码中改用 BigInt。');
    // 当前对象已经出现的属性名。
    const seen = new Set<string>();
    // 逐个处理原始属性，保留重复字段并生成求值提醒。
    for (const entry of node.entries) {
      // 解码后的属性名，用于合法标识符判断。
      const name = keyName(entry.key);
      if (seen.has(name)) warnings.push(`重复字段 ${name} 已保留，JS 求值时后值覆盖前值。`);
      seen.add(name);
      // 保留数据含义的目标文本。
      const after = name === '__proto__' ? `[${singleQuote(name)}]` : IDENTIFIER.test(name) ? name : singleQuote(name);
      edits.push({from: entry.key.start, to: entry.key.end, before: entry.key.raw, after, label: '属性名'});
      visit(entry.value);
    }
    node.children.forEach(visit);
  };
  visit(root);
  // 计算属性包含括号，仍可由 token 排版器处理。
  return {text: layout(applyChanges(source, edits), options.indent, options.compactArrays), warnings: [...new Set(warnings)]};
}
/** 对可能超出安全整数范围的整数给出求值提醒，不改写其内容 */
const NUMBER_UNSAFE = /^[-+]?\d{16,}$/;

/** 逐层解码字符串，仅当结果是完整对象或数组时生成转换候选 */
function decodedObject(raw: string, options: Options): {text: string; layers: number} | null {
  // 外层字符串和最多三层内部编码，不遍历新对象中的字符串。
  let text = raw;
  // 当前字符串解码的层数。
  for (let layers = 1; layers <= 3; layers++) {
    try {
      text = decodeString(text);
      // 仅移除外围空白后的解码内容。
      const trimmed = text.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        if (!options.allowInnerJson5) JSON.parse(trimmed);
        // 保留源范围的数据节点。
        const node = parseData(trimmed);
        if (!['object', 'array'].includes(node.kind)) return null;
        return {text: layout(trimmed, options.indent, options.compactArrays), layers};
      }
      if (!trimmed.startsWith('"') && !trimmed.startsWith("'")) return null;
      text = trimmed;
    } catch {return null;}
  }
  return null;
}

/** 扫描可转换的字段，用源位置区分重复 JSON Pointer 路径 */
export function decodePlan(source: string, options = DEFAULT_OPTIONS): Plan {
  // 整体语法校验阻止错误响应中猜测字段边界。
  const root = parseData(source);
  // 本次处理的结果，用于后续应用或验收。
  const result: Plan = {changes: [], skipped: []};
  // 按源范围遍历字段，保留重复字段与数组索引。
  const visit = (node: DataNode, path: string): void => {
    if (node.kind === 'string') {
      // 成功解码的对象文本及层数。
      const decoded = decodedObject(node.raw, options);
      if (decoded) {
        // 在原字段所在行的缩进下嵌入新对象。
        const startOfLine = source.lastIndexOf('\n', node.start - 1) + 1;
        // 需要在修改后恢复的原始缩进。
        const prefix = source.slice(startOfLine, node.start).match(/^[\t ]*/)?.[0] ?? '';
        // 保留数据含义的目标文本。
        const after = decoded.text.split(/\r?\n/).map((line, index) => index ? prefix + line : line).join(source.includes('\r\n') ? '\r\n' : '\n');
        result.changes.push({from: node.start, to: node.end, before: node.raw, after, label: `${path || '/'} · 字符 ${node.start + 1} · ${decoded.layers} 层解码`, warning: '字符串将变为对象或数组，原接口字段类型将改变', warningCode: {code: 'warning.type'}, location: {code: 'location.field', params: {path: path || '/', offset: node.start + 1, layers: decoded.layers}}});
      }
    }
    node.entries.forEach(entry => visit(entry.value, path + '/' + keyName(entry.key).replace(/~/g, '~0').replace(/\//g, '~1')));
    node.children.forEach((child, index) => visit(child, path + '/' + index));
  };
  visit(root, '');
  return result;
}
