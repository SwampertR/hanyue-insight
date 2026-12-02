import { motion } from 'framer-motion';
import {
  ArrowUpRight,
  Bookmark,
  CheckCircle2,
  Database,
  KeyRound,
  Lock,
  Search,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { DEMO_METRICS, DEMO_TABLES } from '../data/demo';
import type {
  Account,
  Catalog,
  Favorite,
  MetaTable,
  Mode,
  SchemaColumn,
  SchemaTableItem,
} from '../types';
import { OB_EASE, useReducedMotionSafe } from '../ui/motion';
import { SpotlightSurface } from '../ui/SpotlightSurface';

interface Props {
  view: 'metrics' | 'dictionary';
  mode: Mode;
  account: Account;
  catalog: Catalog | null;
  tables: MetaTable[];
  schemaTables: SchemaTableItem[];
  favorites: Favorite[];
  onAsk: (question: string) => void;
  onRemoveFav: (id: string) => void;
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
  onRequestSubmitted?: () => void;
}

const DOMAINS = ['全部', '信贷业务', '风控催收', '财富管理', '账户交易', '客户主档', '公共维度', '综合金融'];

export function CatalogView({
  view,
  mode,
  account,
  catalog,
  tables,
  schemaTables,
  favorites,
  onAsk,
  onRemoveFav,
  onToast,
  onRequestSubmitted,
}: Props) {
  const reducedMotion = useReducedMotionSafe();
  const [query, setQuery] = useState('');
  const [domainFilter, setDomainFilter] = useState('全部');
  const [expandedCols, setExpandedCols] = useState<Record<string, SchemaColumn[]>>({});
  const [loadingCol, setLoadingCol] = useState<string | null>(null);

  // Permission request modal state
  const [reqTarget, setReqTarget] = useState<string | null>(null);
  const [reqReason, setReqReason] = useState('');
  const [submittingReq, setSubmittingReq] = useState(false);

  useEffect(() => {
    if (!reqTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submittingReq) setReqTarget(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [reqTarget, submittingReq]);

  const q = query.trim().toLowerCase();

  const handleExpandTable = async (tableName: string, open: boolean) => {
    if (!open || mode !== 'live' || expandedCols[tableName]) return;
    setLoadingCol(tableName);
    try {
      const detail = await api.govTableDetail(tableName);
      setExpandedCols((prev) => ({ ...prev, [tableName]: detail.columns }));
    } catch {
      /* fallback silently */
    } finally {
      setLoadingCol(null);
    }
  };

  const handleRequestClick = (tableName: string) => {
    if (mode === 'demo' || account.role === 'guest') {
      onToast('游客模式仅支持只读体验。请注册/登录账号后提交表权限申请，由系统管理员审批。', 'warn');
      return;
    }
    setReqTarget(tableName);
    setReqReason(`业务分析需要查询 ${tableName} 数据表`);
  };

  const handleSubmitRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reqTarget) return;
    setSubmittingReq(true);
    try {
      const res = await api.createPermissionRequest({
        target_type: 'table',
        target_value: reqTarget,
        reason: reqReason.trim() || `申请访问表 ${reqTarget}`,
      });
      onToast(res.message || '权限申请已提交，等待管理员审批', 'ok');
      setReqTarget(null);
      setReqReason('');
      onRequestSubmitted?.();
    } catch (err) {
      onToast((err as Error).message || '提交申请失败', 'err');
    } finally {
      setSubmittingReq(false);
    }
  };

  const filteredSchema = useMemo(() => {
    return schemaTables.filter((t) => {
      if (domainFilter !== '全部' && t.domain !== domainFilter) return false;
      if (!q) return true;
      return `${t.name} ${t.display_name} ${t.description} ${t.owner_group}`.toLowerCase().includes(q);
    });
  }, [schemaTables, domainFilter, q]);

  if (view === 'metrics') {
    const liveMetrics = catalog?.metrics ?? [];
    const filteredLive = liveMetrics.filter((m) => `${m.name} ${m.code} ${m.note ?? ''}`.toLowerCase().includes(q));
    const filteredDemo = DEMO_METRICS.filter((m) => `${m.name} ${m.code} ${m.desc}`.toLowerCase().includes(q));

    return (
      <div className="catalog-page">
        <div className="catalog-head">
          <div>
            <span className="catalog-eyebrow">FINANCE SEMANTIC CATALOG</span>
            <h2>金融指标与收藏查询</h2>
            <p>已评审及 YAML 热部署的客户、账户、交易、理财、信贷、风控与催收口径，点击卡片即可发起实时问数。</p>
          </div>
          <label className="catalog-search">
            <Search size={15} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索指标名称、编码或说明…" />
          </label>
        </div>

        {favorites.length > 0 && (
          <section className="catalog-section">
            <h3>
              <Bookmark size={15} /> 收藏查询（{favorites.length}）
            </h3>
            <div className="fav-grid">
              {favorites.map((fav) => (
                <div key={fav.id} className="fav-card ob-surface">
                  <button type="button" className="fav-card-main" onClick={() => onAsk(fav.question)}>
                    <strong>{fav.title}</strong>
                    <span>{fav.question}</span>
                  </button>
                  <button type="button" className="fav-del" onClick={() => onRemoveFav(fav.id)} aria-label="移除收藏">
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {mode === 'live' && filteredLive.length > 0 ? (
          <section className="catalog-section">
            <h3>生产数仓金融指标目录（{filteredLive.length}）</h3>
            <div className="metric-grid">
              {filteredLive.map((m, idx) => (
                <motion.div
                  key={m.code}
                  initial={reducedMotion ? false : { opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.34, delay: Math.min(idx * 0.035, 0.35), ease: OB_EASE }}
                >
                  <SpotlightSurface scan gold={idx === 0} className="metric-card ob-metric-card">
                    <div className="metric-card-top">
                      <strong>{m.name}</strong>
                      <span className="metric-unit">{m.unit}</span>
                    </div>
                    <code>{m.code}</code>
                    <p>{m.note || '按业务状态、币种与时间口径聚合。'}</p>
                    <button
                      type="button"
                      className="metric-ask-btn"
                      onClick={() => onAsk((m.snapshot ? '当前' : '最近30天') + m.name)}
                    >
                      查询该指标 <ArrowUpRight size={13} />
                    </button>
                  </SpotlightSurface>
                </motion.div>
              ))}
            </div>
          </section>
        ) : (
          <section className="catalog-section">
            <h3>核心金融指标（演示语义层）</h3>
            <div className="metric-grid">
              {filteredDemo.map((m, idx) => (
                <motion.div
                  key={m.code}
                  initial={reducedMotion ? false : { opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.34, delay: Math.min(idx * 0.04, 0.32), ease: OB_EASE }}
                >
                  <SpotlightSurface scan gold={idx === 0} className="metric-card ob-metric-card">
                    <div className="metric-card-top">
                      <strong>{m.name}</strong>
                      <span className="metric-unit">{m.unit}</span>
                    </div>
                    <code>{m.code}</code>
                    <p>{m.desc}</p>
                    <button type="button" className="metric-ask-btn" onClick={() => onAsk(m.scenario)}>
                      立即分析 <ArrowUpRight size={13} />
                    </button>
                  </SpotlightSurface>
                </motion.div>
              ))}
            </div>
          </section>
        )}
      </div>
    );
  }

  // Dictionary View: Live MySQL Schema with RBAC + Request Flow
  const useLiveSchema = mode === 'live' && schemaTables.length > 0;
  const fallbackList =
    mode === 'live' && tables.length > 0
      ? tables.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q))
      : DEMO_TABLES.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q));

  return (
    <div className="catalog-page">
      <div className="catalog-head">
        <div>
          <span className="catalog-eyebrow">FINANCE DATA DICTIONARY & ACCESS CONTROL</span>
          <h2>金融数据字典与表权限视图</h2>
          <p>
            透明展示底层 MySQL 生产表结构、动态热更新字段口径及所属权限组；未授权表支持在线发起申请，由系统管理员审批后即时生效。
          </p>
        </div>
        <label className="catalog-search">
          <Search size={15} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索表名、中文业务名或权限组…" />
        </label>
      </div>

      {useLiveSchema ? (
        <>
          <div className="adm-domain-pills dict-domains">
            {DOMAINS.map((d) => (
              <button key={d} type="button" className={domainFilter === d ? 'on' : ''} onClick={() => setDomainFilter(d)}>
                {d}
              </button>
            ))}
          </div>

          <section className="catalog-section">
            <h3>
              <Database size={15} /> 生产库金融业务表 · MySQL 实时同步（{filteredSchema.length}）
            </h3>
            <div className="dict-list">
              {filteredSchema.map((t) => (
                <details
                  key={t.name}
                  className="dict-item live-dict"
                  onToggle={(e) => handleExpandTable(t.name, (e.currentTarget as HTMLDetailsElement).open)}
                >
                  <summary className="dict-summary">
                    <div className="dict-sum-left">
                      <code>{t.name}</code>
                      <strong>{t.display_name !== t.name ? t.display_name : ''}</strong>
                      <span className="dict-desc">{t.description || t.domain}</span>
                    </div>
                    <div className="dict-sum-right">
                      <span className="adm-mini-tag">{t.domain}</span>
                      <span className="adm-mini-tag group">{t.owner_group}</span>
                      <span className="dict-rows">{t.row_count.toLocaleString()} 行</span>
                      {t.accessible ? (
                        <span className="adm-pill pos">
                          <CheckCircle2 size={11} /> 已授权
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="dict-req-btn"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            handleRequestClick(t.name);
                          }}
                        >
                          <Lock size={11} /> 申请权限
                        </button>
                      )}
                    </div>
                  </summary>

                  <div className="dict-col-panel">
                    {loadingCol === t.name ? (
                      <p className="adm-empty">正在读取 MySQL 字段清单…</p>
                    ) : expandedCols[t.name]?.length ? (
                      <table className="adm-table compact">
                        <thead>
                          <tr>
                            <th>字段名</th>
                            <th>类型</th>
                            <th>MySQL 注释</th>
                            <th>中台热更新释义</th>
                          </tr>
                        </thead>
                        <tbody>
                          {expandedCols[t.name].map((c) => (
                            <tr key={c.name}>
                              <td>
                                <code>{c.name}</code> {c.key === 'PRI' && <span className="adm-mini-tag">PK</span>}
                              </td>
                              <td className="mono">{c.column_type}</td>
                              <td className="adm-note">{c.comment || '—'}</td>
                              <td className="adm-note">{c.custom_comment || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <p className="adm-empty">暂无字段明细</p>
                    )}
                  </div>
                </details>
              ))}
            </div>
          </section>
        </>
      ) : (
        <section className="catalog-section">
          <h3>
            <Database size={15} /> 核心金融业务表（{fallbackList.length}）
          </h3>
          <div className="dict-list">
            {fallbackList.map((t) => (
              <details key={t.name} className="dict-item">
                <summary className="dict-summary">
                  <div className="dict-sum-left">
                    <code>{t.name}</code>
                    <span className="dict-desc">{t.description}</span>
                  </div>
                  <div className="dict-sum-right">
                    <button
                      type="button"
                      className="dict-req-btn"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        handleRequestClick(t.name);
                      }}
                    >
                      <KeyRound size={11} /> 申请权限
                    </button>
                  </div>
                </summary>
                {t.documentation && <pre>{t.documentation}</pre>}
              </details>
            ))}
          </div>
        </section>
      )}

      {/* Permission Request Modal */}
      {reqTarget &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="adm-modal-backdrop" role="dialog" aria-modal="true" aria-label="申请数据表访问权限" onClick={() => setReqTarget(null)}>
            <div className="adm-modal ob-surface" onClick={(e) => e.stopPropagation()}>
              <div className="adm-modal-head">
                <h3>
                  <KeyRound size={16} /> 申请数据表访问权限
                </h3>
                <button type="button" className="sb-icon-btn" onClick={() => setReqTarget(null)}>
                  <X size={16} />
                </button>
              </div>
              <form onSubmit={handleSubmitRequest}>
                <p className="adm-modal-sub">
                  申请访问生产表 <code>{reqTarget}</code>，提交后将进入系统管理员审批队列，通过后即时生效。
                </p>
                <label className="adm-field">
                  <span>申请理由</span>
                  <textarea
                    rows={3}
                    value={reqReason}
                    onChange={(e) => setReqReason(e.target.value)}
                    placeholder="请简述您的金融分析用途…"
                    required
                  />
                </label>
                <div className="adm-modal-actions">
                  <button type="button" className="adm-btn ghost" onClick={() => setReqTarget(null)}>
                    取消
                  </button>
                  <button type="submit" className="adm-btn primary" disabled={submittingReq}>
                    <Send size={13} /> {submittingReq ? '提交中…' : '提交审批'}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
