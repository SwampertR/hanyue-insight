import { CheckCircle2, ChevronDown, Clock, Loader2, Minus, XCircle } from 'lucide-react';
import { Fragment, useState } from 'react';
import type { PipelineStep } from '../types';

/** 格式化毫秒耗时：小于 1ms 保留 1 位小数，小于 1s 显示整数毫秒，否则显示 2 位小数秒。 */
export function formatDurationMs(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const clamped = Math.max(0, ms);
  if (clamped === 0) return '0ms';
  if (clamped < 1) return `${clamped.toFixed(1)}ms`;
  if (clamped < 1000) return `${Math.round(clamped)}ms`;
  return `${(clamped / 1000).toFixed(2)}s`;
}

/** 将秒数转换为毫秒后按统一精度格式化，避免快速节点显示成 0.00s。 */
export function formatDurationSec(sec?: number | null): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
  return formatDurationMs(sec * 1000);
}

const STATUS_META: Record<PipelineStep['status'], { text: string; cls: string }> = {
  done: { text: '完成', cls: 'is-done' },
  running: { text: '执行中', cls: 'is-running' },
  error: { text: '中断', cls: 'is-error' },
  skipped: { text: '跳过', cls: 'is-skipped' },
  pending: { text: '待执行', cls: 'is-pending' },
};

function stepTitle(step: PipelineStep): string {
  const statusText = STATUS_META[step.status]?.text ?? step.status;
  const parts = [`${step.label} · ${statusText}`];
  if (typeof step.duration_ms === 'number' && Number.isFinite(step.duration_ms)) {
    const sec = typeof step.duration_s === 'number' ? step.duration_s : step.duration_ms / 1000;
    parts.push(`耗时 ${step.duration_ms.toFixed(1)}ms (${sec.toFixed(3)}s)`);
  }
  if (step.detail) parts.push(step.detail);
  return parts.join('\n');
}

function StepIcon({ status }: { status: PipelineStep['status'] }) {
  if (status === 'done') return <CheckCircle2 size={12} strokeWidth={2.2} />;
  if (status === 'running') return <Loader2 size={12} className="spin" strokeWidth={2.2} />;
  if (status === 'error') return <XCircle size={12} strokeWidth={2.2} />;
  if (status === 'skipped') return <Minus size={11} strokeWidth={2.2} />;
  return <span className="pt-dot" aria-hidden="true" />;
}

interface Props {
  steps?: PipelineStep[];
  totalMs?: number;
  variant?: 'live' | 'inline' | 'compact';
  defaultExpanded?: boolean;
  label?: string;
}

export function PipelineTrace({
  steps,
  totalMs,
  variant = 'compact',
  defaultExpanded = false,
  label,
}: Props) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (!steps || steps.length === 0) return null;

  const summedMs = steps.reduce(
    (acc, s) => acc + (typeof s.duration_ms === 'number' && Number.isFinite(s.duration_ms) ? Math.max(0, s.duration_ms) : 0),
    0,
  );
  const displayTotalMs =
    typeof totalMs === 'number' && Number.isFinite(totalMs) && totalMs >= 0 ? totalMs : summedMs;
  const hasError = steps.some((s) => s.status === 'error');
  const headLabel = label ?? (variant === 'live' ? '实时执行链路' : hasError ? '执行中断链路' : `执行链路 · ${steps.length} 节点`);

  return (
    <div className={`pt-wrap pt--${variant} ${hasError ? 'has-error' : ''}`}>
      <div className="pt-head">
        <span className="pt-title">
          <Clock size={12} />
          <span>{headLabel}</span>
        </span>
        <span className="pt-head-right">
          <span
            className="pt-total num"
            title={`总耗时 ${displayTotalMs.toFixed(1)}ms (${(displayTotalMs / 1000).toFixed(3)}s) · 各节点累计 ${summedMs.toFixed(1)}ms`}
          >
            总耗时 <b>{formatDurationMs(displayTotalMs)}</b>
          </span>
          {variant !== 'live' && (
            <button
              type="button"
              className="pt-toggle"
              aria-expanded={expanded}
              onClick={(e) => {
                e.stopPropagation();
                setExpanded((v) => !v);
              }}
            >
              <span>{expanded ? '收起明细' : '节点明细'}</span>
              <ChevronDown size={12} className={`pt-chevron ${expanded ? 'is-open' : ''}`} />
            </button>
          )}
        </span>
      </div>

      <div className="pt-track" role="list" aria-label="问数执行节点耗时">
        {steps.map((step, idx) => {
          const meta = STATUS_META[step.status] ?? STATUS_META.pending;
          const showDur = typeof step.duration_ms === 'number' && Number.isFinite(step.duration_ms);
          return (
            <Fragment key={step.id}>
              <span
                role="listitem"
                className={`pt-chip ${meta.cls}`}
                title={stepTitle(step)}
              >
                <StepIcon status={step.status} />
                <span className="pt-chip-label">{step.label}</span>
                {showDur && <em className="pt-dur num">{formatDurationMs(step.duration_ms)}</em>}
              </span>
              {idx < steps.length - 1 && (
                <span
                  className={`pt-conn ${step.status === 'done' ? 'is-lit' : step.status === 'running' ? 'is-flowing' : ''}`}
                  aria-hidden="true"
                />
              )}
            </Fragment>
          );
        })}
      </div>

      {expanded && variant !== 'live' && (
        <div className="pt-detail-wrap">
          <table className="pt-detail-table">
            <thead>
              <tr>
                <th>节点</th>
                <th>状态</th>
                <th className="num">耗时 (ms / s)</th>
                <th>执行说明</th>
              </tr>
            </thead>
            <tbody>
              {steps.map((step) => {
                const meta = STATUS_META[step.status] ?? STATUS_META.pending;
                const hasDur = typeof step.duration_ms === 'number' && Number.isFinite(step.duration_ms);
                const sec = typeof step.duration_s === 'number' ? step.duration_s : hasDur ? (step.duration_ms as number) / 1000 : null;
                return (
                  <tr key={step.id}>
                    <td className="pt-td-name">{step.label}</td>
                    <td>
                      <span className={`pt-status-pill ${meta.cls}`}>{meta.text}</span>
                    </td>
                    <td className="num pt-td-dur">
                      {hasDur && sec !== null ? `${step.duration_ms!.toFixed(1)} ms / ${sec.toFixed(3)}s` : '—'}
                    </td>
                    <td className="pt-td-detail">{step.detail || '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
