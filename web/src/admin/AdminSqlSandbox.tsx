import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  Gauge,
  Info,
  Play,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../api';
import type { SqlExecResult, SqlPresetItem } from '../types';

interface Props {
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
}

export function AdminSqlSandbox({ onToast }: Props) {
  const [presets, setPresets] = useState<SqlPresetItem[]>([]);
  const [sql, setSql] = useState('');
  const [applyMasking, setApplyMasking] = useState(true);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<SqlExecResult | null>(null);

  useEffect(() => {
    api
      .adminSqlPresets()
      .then((res) => {
        setPresets(res.presets);
        if (res.presets.length > 0 && !sql) {
          setSql(res.presets[1]?.sql || res.presets[0].sql);
        }
      })
      .catch((e) => onToast((e as Error).message || '加载预设 SQL 失败', 'err'));
  }, [onToast]);

  const handleRun = async (overrideSql?: string, overrideMask?: boolean) => {
    const query = (overrideSql ?? sql).trim();
    if (!query) return;
    setRunning(true);
    try {
      const res = await api.adminSqlExecute({
        sql: query,
        apply_masking: overrideMask ?? applyMasking,
        limit: 50,
      });
      setResult(res);
      onToast(
        `SQL 执行成功：返回 ${res.row_count} 行（${res.elapsed_ms} ms），EXPLAIN 评分 ${res.plan_score} 分`,
        'ok',
      );
    } catch (e) {
      onToast((e as Error).message || 'SQL 执行失败', 'err');
    } finally {
      setRunning(false);
    }
  };

  const handleExportCsv = () => {
    if (!result || !result.columns.length) return;
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [
      result.columns.map(esc).join(','),
      ...result.rows.map((r) => result.columns.map((c) => esc(r[c])).join(',')),
    ];
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `越界问数_SQL沙箱结果_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    onToast('已导出 CSV 结果集', 'ok');
  };

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">ADMIN READ-ONLY SQL WORKBENCH & EXPLAIN ANALYZER</span>
          <h2>只读 SQL 沙箱与 MySQL EXPLAIN 执行计划诊断</h2>
          <p>
            仅超级管理员 <strong>yuehan</strong> 可用，运行在 <code>START TRANSACTION READ ONLY</code> + 5s 超时防线内；支持一键切换<strong>敏感字段动态脱敏</strong>并实时输出 MySQL 执行计划评分。
          </p>
        </div>
        <div className="adm-head-actions">
          <button
            type="button"
            className={`adm-btn ${applyMasking ? 'primary' : 'ghost'}`}
            onClick={() => {
              const next = !applyMasking;
              setApplyMasking(next);
              if (result) handleRun(sql, next);
            }}
            title="开启后将自动对姓名、银行卡号、交易对手账号应用脱敏策略"
          >
            {applyMasking ? <EyeOff size={14} /> : <Eye size={14} />}
            {applyMasking ? '动态脱敏：已开启' : '动态脱敏：原文明文'}
          </button>
          <button type="button" className="adm-btn primary" onClick={() => handleRun()} disabled={running}>
            <Play size={14} className={running ? 'spin' : ''} />
            {running ? '正在执行…' : '执行 SQL & EXPLAIN'}
          </button>
        </div>
      </div>

      {/* One-Click Interview Presets */}
      <div className="adm-preset-strip">
        {presets.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`adm-preset-card ${sql.trim() === p.sql.trim() ? 'on' : ''}`}
            onClick={() => {
              setSql(p.sql);
              handleRun(p.sql);
            }}
          >
            <span className="adm-preset-tag">{p.tag}</span>
            <strong>{p.title}</strong>
          </button>
        ))}
      </div>

      {/* SQL Editor */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>
            <Terminal size={15} /> 受控只读 SQL 编辑器（仅允许 SELECT / WITH，禁止 DDL/DML）
          </h3>
          <span className="adm-muted-tag">自动注入 LIMIT 保护 · 执行记录写入中台安全审计</span>
        </div>
        <textarea
          className="adm-sql-editor"
          value={sql}
          onChange={(e) => setSql(e.target.value)}
          spellCheck={false}
          rows={9}
          placeholder="输入只读 SELECT 查询，或点击上方金融场景模板一键运行…"
        />
      </section>

      {/* EXPLAIN Execution Plan Diagnostics */}
      {result && (
        <>
          <section className="adm-card">
            <div className="adm-card-head wrap">
              <h3>
                <Gauge size={15} /> MySQL EXPLAIN 执行计划与性能诊断
              </h3>
              <div className="adm-eval-badges">
                <span className={`adm-pill ${result.plan_score >= 85 ? 'pos' : result.plan_score >= 70 ? 'warn' : 'neg'}`}>
                  执行计划健康分 {result.plan_score} / 100
                </span>
                <span className="adm-pill accent">查询耗时 {result.elapsed_ms} ms</span>
                <span className="adm-pill neutral">返回 {result.row_count} 行</span>
                {result.masked_columns.length > 0 && (
                  <span className="adm-pill pos">
                    <ShieldCheck size={12} /> 已脱敏 {result.masked_columns.length} 列：{result.masked_columns.join(', ')}
                  </span>
                )}
              </div>
            </div>

            <div className="adm-tip-list">
              {result.plan_tips.map((tip, i) => (
                <div key={i} className={`adm-tip-item ${tip.level}`}>
                  {tip.level === 'ok' ? (
                    <CheckCircle2 size={14} />
                  ) : tip.level === 'warn' ? (
                    <AlertTriangle size={14} />
                  ) : (
                    <Info size={14} />
                  )}
                  <span>{tip.text}</span>
                </div>
              ))}
            </div>

            {result.explain.length > 0 && (
              <div className="adm-table-wrap">
                <table className="adm-table compact">
                  <thead>
                    <tr>
                      <th>id</th>
                      <th>select_type</th>
                      <th>table</th>
                      <th>type</th>
                      <th>key (命中索引)</th>
                      <th className="num">rows (预估扫描)</th>
                      <th className="num">filtered</th>
                      <th>Extra</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.explain.map((er, idx) => {
                      const isAll = String(er.type) === 'ALL';
                      return (
                        <tr key={idx}>
                          <td className="mono">{String(er.id ?? '')}</td>
                          <td className="mono">{String(er.select_type ?? '')}</td>
                          <td><code>{String(er.table ?? '')}</code></td>
                          <td>
                            <span className={`adm-pill ${isAll ? 'warn' : 'pos'}`}>
                              {String(er.type ?? '')}
                            </span>
                          </td>
                          <td><code>{String(er.key || '—')}</code></td>
                          <td className="num">{Number(er.rows || 0).toLocaleString()}</td>
                          <td className="num">{String(er.filtered ?? '')}%</td>
                          <td className="adm-note">{String(er.Extra || '—')}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Query Results Table */}
          <section className="adm-card">
            <div className="adm-card-head">
              <h3>查询结果集（{result.row_count} 行）</h3>
              <button type="button" className="adm-btn ghost sm" onClick={handleExportCsv}>
                <Download size={13} /> 导出 CSV
              </button>
            </div>
            <div className="adm-table-wrap">
              <table className="adm-table compact">
                <thead>
                  <tr>
                    {result.columns.map((col) => {
                      const isMasked = result.masked_columns.includes(col);
                      return (
                        <th key={col}>
                          {col}
                          {isMasked && <span className="adm-mask-badge">已脱敏</span>}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((row, idx) => (
                    <tr key={idx}>
                      {result.columns.map((col) => {
                        const isMasked = result.masked_columns.includes(col);
                        const val = row[col];
                        return (
                          <td key={col} className={isMasked ? 'masked-cell' : typeof val === 'number' ? 'num' : ''}>
                            {val === null || val === undefined ? '—' : String(val)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
