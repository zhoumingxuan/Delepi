export class TextDecodingError extends Error {
  constructor(readonly retryAsGb18030 = false) {
    super('无法按 UTF-8 打开文件，请检查文件编码。原文件未修改');
  }
}

// 首块决定字节序。仅无标记且 UTF-8 解码失败时，才从文件开头按 GB18030 重读。
export function createTextDecoder(first: Buffer, retryAsGb18030 = false) {
  const mark = first.length >= 2 ? first.readUInt16BE() : 0;
  const bom = mark === 0xefbb && first[2] === 0xbf ? '\uFEFF' : '';
  const encoding = mark === 0xfffe ? 'utf-16le' : mark === 0xfeff ? 'utf-16be'
    : retryAsGb18030 && !bom ? 'gb18030' : 'utf-8';
  const decoder = new TextDecoder(encoding, { fatal: true });
  const converted = encoding !== 'utf-8';
  function decode(chunk?: Buffer) {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch {
      // 单独结束解码，防止仅末尾截断的 UTF-8 被误当作完整的 GB18030。
      throw new TextDecodingError(!!chunk && !bom && !converted);
    }
  }
  return { decode, bom, converted };
}

export function decodeForEdit(bytes: Buffer) {
  let decoder = createTextDecoder(bytes);
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch (error) {
    if (!(error instanceof TextDecodingError && error.retryAsGb18030)) throw error;
    decoder = createTextDecoder(bytes, true);
    text = decoder.decode(bytes);
  }
  return { text: text + decoder.decode(), bom: decoder.bom, converted: decoder.converted };
}
