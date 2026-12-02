import {
  CheckCircle2,
  Clock,
  Pause,
  Play,
  RefreshCw,
  Timer,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { JobRunItem, ScheduledJobItem } from '../types';

interface Props {
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
}

export function AdminJobs({ onToast }: Props) {
  const [jobs, setJobs] = useState<ScheduledJobItem[]>([]);
  const [runs, setRuns] = useState<JobRunItem[]>([]);
  const [runningCodes, setRunningCodes] = useState<Set<string>>(() => new Set());
  const [intervals, setIntervals] = useState<Record<string, string>>({});

  const clampInterval = (raw: string | undefined, fallback: number) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return Math.max(5, Math.min(10080, fallback));
    return Math.max(5, Math.min(10080, Math.round(n)));
  };

  const load = useCallback(async (reset = false) => {
    try {
      const res = await api.adminJobs();
      setJobs(res.jobs);
      setRuns(res.runs);
      setIntervals((prev) => {
        const next: Record<string, string> = {};
        for (const j of res.jobs) next[j.code] = !reset && prev[j.code] !== undefined ? prev[j.code] : String(j.interval_minutes);
        return next;
      });
    } catch (e) {
      onToast((e as Error).message || '加载定时任务失败', 'err');
    }
  }, [onToast]);

  useEffect(() => {
    load();
  }, [load]);

  const handleRunNow = async (job: ScheduledJobItem) => {
    setRunningCodes((prev) => new Set(prev).add(job.code));
    try {
      const res = await api.adminRunJob(job.code);
      onToast(`${job.name}执行完成（${res.duration_ms} ms）：${res.message}`, res.status === 'success' ? 'ok' : 'err');
      await load(false);
    } catch (e) {
      onToast((e as Error).message || '任务执行失败', 'err');
    } finally {
      setRunningCodes((prev) => { const next = new Set(prev); next.delete(job.code); return next; });
    }
  };

  const handleToggleJob = async (job: ScheduledJobItem) => {
    const nextEnabled = !job.enabled;
    const val = clampInterval(intervals[job.code], job.interval_minutes);
    try {
      await api.adminUpdateJob(job.code, { enabled: nextEnabled, interval_minutes: val });
      onToast(`${job.name}已${nextEnabled ? '开启自动调度' : '暂停调度'}`, 'ok');
      await load(false);
    } catch (e) {
      onToast((e as Error).message || '更新调度配置失败', 'err');
    }
  };

  const handleSaveInterval = async (job: ScheduledJobItem) => {
    const val = clampInterval(intervals[job.code], job.interval_minutes);
    try {
      await api.adminUpdateJob(job.code, { enabled: Boolean(job.enabled), interval_minutes: val });
      setIntervals((prev) => ({ ...prev, [job.code]: String(val) }));
      onToast(`已调整「${job.name}」执行周期为每 ${val} 分钟`, 'ok');
      await load(false);
    } catch (e) {
      onToast((e as Error).message || '保存周期失败', 'err');
    }
  };

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">ASYNCIO BACKGROUND SCHEDULER</span>
          <h2>定时任务与自动化巡检中心</h2>
          <p>内置 4 项真实后端异步巡检任务，支持在线启停、周期调节与一键手动触发，持续保障 MySQL 元数据同步与 SQL 评测基线健康。</p>
        </div>
        <button type="button" className="adm-btn ghost" onClick={() => load(true)}>
          <RefreshCw size={14} /> 刷新状态
        </button>
      </div>

      <div className="adm-job-grid">
        {jobs.map((job) => {
          const isRunning = runningCodes.has(job.code);
          return (
            <div key={job.code} className="adm-card adm-job-card">
              <div className="adm-job-top">
                <div>
                  <h3>{job.name}</h3>
                  <code>{job.code}</code>
                </div>
                <span className={`adm-pill ${job.enabled ? 'pos' : 'neutral'}`}>
                  {job.enabled ? '调度中' : '已暂停'}
                </span>
              </div>

              <p className="adm-job-desc">{job.description}</p>

              <div className="adm-job-meta">
                <span>
                  <Clock size={12} /> 上次执行：{job.last_run_at || '等待首次调度'}
                </span>
                <span>累计执行 {job.run_count} 次</span>
              </div>

              {job.last_message && (
                <div className={`adm-job-msg ${job.last_status === 'failed' ? 'err' : 'ok'}`}>
                  {job.last_status === 'failed' ? <XCircle size={13} /> : <CheckCircle2 size={13} />}
                  <span>{job.last_message}</span>
                </div>
              )}

              <div className="adm-job-controls">
                <label className="adm-interval">
                  <Timer size={13} />
                  <span>每</span>
                  <input
                    type="number"
                    min={5}
                    max={10080}
                    value={intervals[job.code] ?? String(job.interval_minutes)}
                    onChange={(e) => setIntervals((prev) => ({ ...prev, [job.code]: e.target.value }))}
                  />
                  <span>分钟</span>
                  <button type="button" className="adm-mini-btn" onClick={() => handleSaveInterval(job)}>
                    保存
                  </button>
                </label>

                <div className="adm-row-actions">
                  <button type="button" className="adm-btn ghost sm" onClick={() => handleToggleJob(job)}>
                    {job.enabled ? <Pause size={13} /> : <Play size={13} />}
                    {job.enabled ? '暂停' : '启用'}
                  </button>
                  <button
                    type="button"
                    className="adm-btn primary sm"
                    onClick={() => handleRunNow(job)}
                    disabled={isRunning}
                  >
                    <Play size={13} className={isRunning ? 'spin' : ''} />
                    {isRunning ? '执行中…' : '立即执行'}
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Execution history */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>最近调度执行历史（{runs.length}）</h3>
        </div>
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>执行时间</th>
                <th>任务编码</th>
                <th>触发方式</th>
                <th>结果</th>
                <th className="num">耗时</th>
                <th>巡检摘要</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="mono">{(r.created_at || '').slice(5) || '—'}</td>
                  <td><code>{r.job_code}</code></td>
                  <td><span className="adm-pill neutral">{r.triggered_by}</span></td>
                  <td>
                    <span className={`adm-pill ${r.status === 'success' ? 'pos' : 'neg'}`}>
                      {r.status === 'success' ? '成功' : '失败'}
                    </span>
                  </td>
                  <td className="num">{r.duration_ms} ms</td>
                  <td className="adm-note">{r.message}</td>
                </tr>
              ))}
              {runs.length === 0 && (
                <tr>
                  <td colSpan={6} className="adm-empty">
                    暂无执行日志，点击上方任意任务的「立即执行」即可实时观测运行结果。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
