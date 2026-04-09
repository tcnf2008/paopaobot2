import type { TranscriptFileChangeDisplay } from "@paopao/shared";

function renderLineNumber(value: number | null): string {
  if (value === null) {
    return "";
  }

  return String(value);
}

export function FileChangeDiff({ change }: { change: TranscriptFileChangeDisplay }) {
  return (
    <div className="diff-view">
      {change.hunks.map((hunk, hunkIndex) => (
        <section key={`${change.path}-hunk-${hunkIndex}`} className="diff-hunk">
          <div className="diff-hunk-header">{hunk.header}</div>
          <div className="diff-hunk-lines">
            {hunk.lines.map((line, lineIndex) => (
              <div
                key={`${change.path}-hunk-${hunkIndex}-line-${lineIndex}`}
                className={`diff-line diff-line-${line.type}`}
              >
                <span className="diff-line-number">
                  {renderLineNumber(line.oldLineNumber)}
                </span>
                <span className="diff-line-number">
                  {renderLineNumber(line.newLineNumber)}
                </span>
                <span className="diff-line-prefix">
                  {line.type === "add"
                    ? "+"
                    : line.type === "remove"
                      ? "-"
                      : " "}
                </span>
                <span className="diff-line-text">{line.text || " "}</span>
              </div>
            ))}
          </div>
          {hunk.truncated ? <div className="diff-truncated">仅显示部分 diff</div> : null}
        </section>
      ))}
      {change.truncated ? <div className="diff-truncated">本次文件变更较大，diff 已截断显示</div> : null}
    </div>
  );
}

