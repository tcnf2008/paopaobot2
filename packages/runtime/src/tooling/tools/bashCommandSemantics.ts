/**
 * Shell 命令退出码语义解析模块
 *
 * 许多日常命令行工具会用非零退出码来表示正常的状态信息（如查找未命中、比较有差异），
 * 而非系统执行崩溃。
 * 例如：
 * - grep / rg 在没有匹配项时返回 1，属于正常查询结果，而非工具错误；
 * - diff 在文件存在差异时返回 1；
 * - test / [ 在条件判定为 false 时返回 1。
 */

export type CommandSemanticResult = {
  isError: boolean;
  message?: string;
};

export type CommandSemanticHandler = (
  exitCode: number,
  stdout: string,
  stderr: string
) => CommandSemanticResult;

const COMMAND_SEMANTICS: Record<string, CommandSemanticHandler> = {
  // grep & rg & findstr: 0=找到匹配, 1=未找到匹配(正常状态), >=2=语法或系统错误
  grep: (exitCode) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? "No matches found" : undefined
  }),
  rg: (exitCode) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? "No matches found" : undefined
  }),
  findstr: (exitCode) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? "No matches found" : undefined
  }),

  // diff & cmp & fc: 0=无差异, 1=有差异(正常状态), >=2=错误
  diff: (exitCode) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? "Files differ" : undefined
  }),
  cmp: (exitCode) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? "Files differ" : undefined
  }),
  fc: (exitCode) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? "Files differ" : undefined
  }),

  // test / [: 0=条件为真, 1=条件为假(正常状态), >=2=语法错误
  test: (exitCode) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? "Condition is false" : undefined
  }),
  "[": (exitCode) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? "Condition is false" : undefined
  }),

  // find: 0=成功, 1=部分目录无权限(部分成功), >=2=错误
  find: (exitCode) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? "Some directories were inaccessible" : undefined
  }),

  // robocopy (Windows): exitCode < 8 均为正常复制或部分更新成功，>= 8 才是严重错误
  robocopy: (exitCode) => ({
    isError: exitCode >= 8,
    message: exitCode === 0 ? "No files were copied" : exitCode < 8 ? "Files copied successfully" : "Robocopy failed"
  })
};

/**
 * 引号感知的命令行切分，避免将双引号或单引号内部的控制符（;, &&, ||, |）误当作分隔符
 */
function splitPreservingQuotes(text: string, delimiterPattern: RegExp): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let isEscaped = false;

  let i = 0;
  while (i < text.length) {
    const char = text[i];

    if (isEscaped) {
      current += char;
      isEscaped = false;
      i++;
      continue;
    }

    if (char === "\\") {
      current += char;
      isEscaped = true;
      i++;
      continue;
    }

    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += char;
      i++;
      continue;
    }

    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += char;
      i++;
      continue;
    }

    // 只有在引号外部，才匹配控制操作符
    if (!inSingleQuote && !inDoubleQuote) {
      const remaining = text.slice(i);
      const match = remaining.match(delimiterPattern);
      if (match && match.index === 0) {
        segments.push(current.trim());
        current = "";
        i += match[0].length;
        continue;
      }
    }

    current += char;
    i++;
  }

  if (current.trim()) {
    segments.push(current.trim());
  }

  return segments.filter(Boolean);
}

/**
 * 从复合 shell 命令中启发式提取决定最终退出码的命令名
 */
export function extractBaseCommand(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) {
    return "";
  }

  // 1. 按换行切分，取最后一行有效非注释语句
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !l.startsWith("#"));
  const lastLine = lines[lines.length - 1] || trimmed;

  // 2. 引号安全处理 Shell 控制操作符：分号 (;)、逻辑与 (&&)、逻辑或 (||)
  const statements = splitPreservingQuotes(lastLine, /^(?:;|\&\&|\|\|)/);
  const lastStatement = statements[statements.length - 1] || lastLine;

  // 3. 引号安全处理管道 (|)，取管道的最后一个命令
  const pipeSegments = splitPreservingQuotes(lastStatement, /^\|/);
  const lastPipelineCmd = pipeSegments[pipeSegments.length - 1] || lastStatement;

  // 4. 去除前置环境变量赋值 (如 FOO=bar BAZ="qux" cmd ...) 和前缀命令 (sudo, nohup, time, env 等)
  const tokens = lastPipelineCmd.split(/\s+/).filter(Boolean);
  let cmdIndex = 0;
  while (cmdIndex < tokens.length) {
    const token = tokens[cmdIndex];
    // 环境变量赋值格式 VAR=value
    if (/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(token)) {
      cmdIndex++;
      continue;
    }
    // 常见前缀命令及其选项参数
    if (["sudo", "nohup", "time", "nice", "env", "builtin", "command"].includes(token)) {
      cmdIndex++;
      while (cmdIndex < tokens.length && tokens[cmdIndex].startsWith("-")) {
        const opt = tokens[cmdIndex];
        cmdIndex++;
        // 带参数值的选项（如 -u user, -g group, -C dir）
        if (["-u", "-g", "-C", "-p"].includes(opt) && cmdIndex < tokens.length) {
          cmdIndex++;
        }
      }
      continue;
    }
    break;
  }

  const rawCmd = tokens[cmdIndex] || "";
  // 去除路径前缀（如 /usr/bin/grep -> grep）
  const baseCmd = rawCmd.split("/").pop() ?? rawCmd;
  // 去除 Windows .exe 后缀并转为小写
  return baseCmd.replace(/\.exe$/i, "").toLowerCase();
}

/**
 * 依据命令语义规则解析退出码含义
 */
export function interpretCommandResult(
  command: string,
  exitCode: number,
  stdout: string,
  stderr: string
): CommandSemanticResult {
  if (exitCode === 0) {
    return { isError: false };
  }

  const baseCommand = extractBaseCommand(command);
  const handler = COMMAND_SEMANTICS[baseCommand];
  if (handler) {
    return handler(exitCode, stdout, stderr);
  }

  return {
    isError: true,
    message: `Command failed with exit code ${exitCode}`
  };
}
