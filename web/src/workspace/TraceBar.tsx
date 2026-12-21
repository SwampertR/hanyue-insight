import { AnimatePresence, motion } from 'framer-motion';
import { Check, ChevronDown, Copy, Database, GitBranch, ShieldCheck, Terminal } from 'lucide-react';
import { useState } from 'react';
import type { Trace } from '../types';
import { highlightSql } from '../lib/sql';
import { OB_EASE } from '../ui/motion';
import { PipelineTrace } from './PipelineTrace';

interface Props {
  trace: Trace;
}

export function TraceBar({ trace }: Props) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const secs = trace.elapsedMs >= 1000 ? `${(trace.elapsedMs / 1000).toFixed(2)}s` : `${Math.round(trace.elapsedMs)}ms`;
  const tableCount = Math.max(1, trace.tables.length);
  const lineageNodes = trace.lineage.length ? trace.lineage : trace.tables;
  const primaryTable = lineageNodes[0] ?? 'finance_dw';

  const copySql = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(trace.sql);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* clipboard blocked */
    }
  };

  return (
    <div className={`trace-bar ob-trace-bar ${open ? 'is-open' : ''}`}>
      <button type="button" className="trace-trigger" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="trace-left">
          <span className="trace-verified-pill">
            <ShieldCheck size={13} className="trace-check" />
            <span>已验证血缘</span>
          </span>
          <span className="trace-summary">
            检索 <b>{tableCount}</b> 表 · 返回 <b>{trace.rows}</b> 行 · 耗时 <b>{secs}</b>
          </span>
          <span className="trace-table-preview">
            <Database size={11} />
            {primaryTable}
            {lineageNodes.length > 1 ? ` +${lineageNodes.length - 1}` : ''}
          </span>
        </span>
        <span className="trace-right">
          <span className="trace-hint">{open ? '收起 SQL 与血缘' : '展开 SQL 与血缘'}</span>
          <ChevronDown size={15} className="trace-chevron" />
        </span>
      </button>

      {trace.steps && trace.steps.length > 0 && (
        <PipelineTrace steps={trace.steps} totalMs={trace.elapsedMs} variant="compact" />
      )}

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            className="trace-body-wrap"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.28, ease: OB_EASE }}
          >
            <div className="trace-body">
              <div className="trace-meta-row">
                <div className="lineage-group">
                  <span className="lineage-label">
                    <GitBranch size={13} /> 数据血缘链路
                  </span>
                  <div className="lineage-pills">
                    {lineageNodes.map((tbl, idx, arr) => (
                      <span key={`${tbl}-${idx}`} className="lineage-item">
                        <span className="lineage-pill">
                          <Database size={11} />
                          {tbl}
                        </span>
                        {idx < arr.length - 1 && <span className="lineage-sep">→</span>}
                      </span>
                    ))}
                  </div>
                </div>
                <button type="button" className="sql-copy-btn" onClick={copySql}>
                  {copied ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copied ? '已复制只读 SQL' : '复制 SQL'}</span>
                </button>
              </div>

              <div className="sql-block-shell">
                <div className="sql-block-head">
                  <span>
                    <Terminal size={12} /> READ-ONLY COMPILED SQL
                  </span>
                  <span className="num">{secs} · {trace.rows} ROWS</span>
                </div>
                <pre className="sql-block">
                  <code dangerouslySetInnerHTML={{ __html: highlightSql(trace.sql) }} />
                </pre>
              </div>

              {trace.traceId && <div className="trace-id">AUDIT TRACE ID · {trace.traceId}</div>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
