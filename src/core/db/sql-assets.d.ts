/**
 * .sql 资源模块声明：Vite ?raw 导入（构建期将 SQL 正文内联为字符串）。
 * 打包约束：electron-builder 的 files 仅包含 dist/** 与 package.json，
 * 源码目录下的 .sql 不会随包下发，因此运行期只能使用构建期内联的字符串，
 * 不得改为运行期按文件路径读取。
 */
declare module '*.sql?raw' {
  /** SQL 文件正文（按 UTF-8 读取，内容与源文件逐字一致） */
  const sqlText: string;
  export default sqlText;
}
