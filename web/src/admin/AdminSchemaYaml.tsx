import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileCode2,
  Flame,
  GitCompare,
  History,
  Layers,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Upload,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type {
  GovGroup,
  KbVersionItem,
  KnowledgeBaseItem,
  SchemaTableDetail,
  SchemaTableItem,
  YamlCheck,
  YamlDeployResult,
  YamlDiffResult,
} from '../types';

interface Props {
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
  onCatalogRefresh?: () => void;
  draftYaml?: string;
  onDraftConsumed?: () => void;
}

const DOMAINS = ['全部', '信贷业务', '风控催收', '财富管理', '账户交易', '客户主档', '公共维度', '综合金融'];

export function AdminSchemaYaml({ onToast, onCatalogRefresh, draftYaml, onDraftConsumed }: Props) {
  const [mode, setMode] = useState<'tables' | 'yaml' | 'versions'>('tables');
  const [tables, setTables] = useState<SchemaTableItem[]>([]);
  const [kbs, setKbs] = useState<KnowledgeBaseItem[]>([]);
  const [groups, setGroups] = useState<GovGroup[]>([]);
  const [mysqlCount, setMysqlCount] = useState(0);
  const [search, setSearch] = useState('');
  const [domainFilter, setDomainFilter] = useState('全部');

  // Selected table editor state
  const [selectedName, setSelectedName] = useState<string>('');
  const [detail, setDetail] = useState<SchemaTableDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [editDisplay, setEditDisplay] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editDomain, setEditDomain] = useState('综合金融');
  const [editGroup, setEditGroup] = useState('trial_readonly');
  const [editKb, setEditKb] = useState('finance_core');
  const [colNotes, setColNotes] = useState<Record<string, string>>({});
  const [savingTable, setSavingTable] = useState(false);

  // YAML hot-deploy state
  const [yamlText, setYamlText] = useState('');
  const [validating, setValidating] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [checks, setChecks] = useState<YamlCheck[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [yamlValid, setYamlValid] = useState<boolean | null>(null);
  const [deployResult, setDeployResult] = useState<YamlDeployResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Version Snapshots, Diff & Rollback state
  const [versions, setVersions] = useState<KbVersionItem[]>([]);
  const [fromVerId, setFromVerId] = useState<number>(0);
  const [toVerId, setToVerId] = useState<number>(0);
  const [diffResult, setDiffResult] = useState<YamlDiffResult | null>(null);
  const [rollingBackId, setRollingBackId] = useState<number | null>(null);
  const selectedNameRef = useRef<string>('');
  const tablesRef = useRef<SchemaTableItem[]>([]);
  const templateLoadedRef = useRef(false);
  const diffReqRef = useRef(0);
  selectedNameRef.current = selectedName;
  tablesRef.current = tables;

  const loadSchema = useCallback(async () => {
    try {
      const [s, g] = await Promise.all([api.govSchema(), api.govGroups()]);
      setTables(s.tables);
      setKbs(s.knowledge_bases);
      setMysqlCount(s.mysql_table_count);
      setGroups(g.groups);
      if (!selectedNameRef.current && s.tables.length > 0) {
        const preferred = s.tables.find((t) => t.name === 'loan_contract') ?? s.tables[0];
        setSelectedName(preferred.name);
      }
    } catch (e) {
      onToast((e as Error).message || '加载 MySQL 数据字典失败', 'err');
    }
  }, [onToast]);

  const loadVersions = useCallback(async () => {
    try {
      const res = await api.adminYamlVersions();
      setVersions(res.versions);
      if (res.versions.length >= 2) {
        const latest = res.versions[0].id;
        const prev = res.versions[1].id;
        setFromVerId((c) => c || prev);
        setToVerId((c) => c || latest);
      }
    } catch (e) {
      onToast((e as Error).message || '加载版本快照失败', 'err');
    }
  }, [onToast]);

  useEffect(() => {
    loadSchema();
    loadVersions();
  }, [loadSchema, loadVersions]);

  // Accept incoming YAML draft from Knowledge Gap Flywheel
  useEffect(() => {
    if (draftYaml) {
      setYamlText(draftYaml);
      setMode('yaml');
      setChecks([]);
      setWarnings([]);
      setYamlValid(null);
      setDeployResult(null);
      onDraftConsumed?.();
    }
  }, [draftYaml, onDraftConsumed]);

  useEffect(() => {
    if (!selectedName) return;
    let cancelled = false;
    setLoadingDetail(true);
    api
      .govTableDetail(selectedName)
      .then((d) => {
        if (cancelled) return;
        setDetail(d);
        const listRow = tablesRef.current.find((t) => t.name === selectedName);
        setEditDisplay(d.display_name || listRow?.display_name || selectedName);
        setEditDesc(d.description || listRow?.description || '');
        setEditDomain(d.domain || '综合金融');
        setEditGroup(d.owner_group || 'trial_readonly');
        setEditKb(d.kb_code || 'finance_core');
        const map: Record<string, string> = {};
        for (const c of d.columns) {
          if (c.custom_comment) map[c.name] = c.custom_comment;
        }
        setColNotes(map);
      })
      .catch((e) => onToast((e as Error).message || '读取表字段失败', 'err'))
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedName, onToast]);

  const loadTemplate = async () => {
    try {
      const res = await api.adminYamlTemplate();
      setYamlText(res.template);
      setChecks([]);
      setWarnings([]);
      setYamlValid(null);
      setDeployResult(null);
      onToast('已载入信贷风控标准 YAML 模板', 'ok');
    } catch (e) {
      onToast((e as Error).message || '载入模板失败', 'err');
    }
  };

  useEffect(() => {
    if (mode === 'yaml' && !yamlText && !templateLoadedRef.current) {
      templateLoadedRef.current = true;
      loadTemplate();
    }
  }, [mode, yamlText]);

  // Auto-run diff when version selectors change on versions tab (stale-request guarded)
  useEffect(() => {
    if (mode !== 'versions') return;
    if (!fromVerId || !toVerId || fromVerId === toVerId) {
      setDiffResult(null);
      return;
    }
    const reqId = ++diffReqRef.current;
    api
      .adminYamlDiff(fromVerId, toVerId)
      .then((d) => { if (diffReqRef.current === reqId) setDiffResult(d); })
      .catch((e) => { if (diffReqRef.current === reqId) onToast((e as Error).message || '版本对比失败', 'err'); });
  }, [mode, fromVerId, toVerId, onToast]);

  const filteredTables = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tables.filter((t) => {
      if (domainFilter !== '全部' && t.domain !== domainFilter) return false;
      if (!q) return true;
      return `${t.name} ${t.display_name} ${t.description} ${t.owner_group}`.toLowerCase().includes(q);
    });
  }, [tables, search, domainFilter]);

  const handleSaveTable = async () => {
    if (!selectedName) return;
    setSavingTable(true);
    try {
      const cleanedCols: Record<string, string> = {};
      for (const [k, v] of Object.entries(colNotes)) {
        if (v.trim()) cleanedCols[k] = v.trim();
      }
      await api.adminUpdateTable(selectedName, {
        display_name: editDisplay.trim(),
        description: editDesc.trim(),
        domain: editDomain,
        owner_group: editGroup,
        kb_code: editKb,
        column_overrides: cleanedCols,
      });
      onToast(`表 ${selectedName} 元数据与权限组已热部署生效`, 'ok');
      await loadSchema();
    } catch (e) {
      onToast((e as Error).message || '保存失败', 'err');
    } finally {
      setSavingTable(false);
    }
  };

  const handleValidateYaml = async () => {
    if (!yamlText.trim()) return;
    setValidating(true);
    try {
      const res = await api.adminYamlValidate(yamlText);
      setChecks(res.checks);
      setWarnings(res.warnings);
      setYamlValid(res.valid);
      onToast(
        res.valid
          ? `MySQL 实时校验通过：${res.summary.tables} 张表、${res.summary.metrics} 个指标、${res.summary.faqs} 条 FAQ`
          : '校验完成，存在部分表/字段告警，请查看右侧明细',
        res.valid ? 'ok' : 'warn',
      );
    } catch (e) {
      onToast((e as Error).message || 'YAML 校验失败', 'err');
    } finally {
      setValidating(false);
    }
  };

  const handleDeployYaml = async () => {
    if (!yamlText.trim()) return;
    setDeploying(true);
    try {
      const res = await api.adminYamlDeploy(yamlText);
      setDeployResult(res);
      setChecks(res.checks);
      setWarnings(res.warnings);
      setYamlValid(res.checks.every((c) => c.ok) && res.warnings.length === 0);
      onToast(
        `知识库「${res.kb_name}」热部署成功并生成版本快照！已动态生效 ${res.tables_deployed} 张表、${res.metrics_deployed} 个指标`,
        'ok',
      );
      await Promise.all([loadSchema(), loadVersions()]);
      onCatalogRefresh?.();
    } catch (e) {
      onToast((e as Error).message || '热部署失败', 'err');
    } finally {
      setDeploying(false);
    }
  };

  const handleUploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const res = await api.adminYamlUpload(file);
      setYamlText(res.yaml_text);
      setChecks(res.checks);
      setWarnings(res.warnings);
      setYamlValid(res.valid);
      onToast(`已导入 ${res.filename} 并完成 MySQL 实时校验`, res.valid ? 'ok' : 'warn');
    } catch (err) {
      onToast((err as Error).message || '上传失败', 'err');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRollback = async (ver: KbVersionItem) => {
    setRollingBackId(ver.id);
    try {
      const res = await api.adminYamlRollback(ver.id);
      setYamlText(res.yaml_text);
      onToast(`已一键热回滚至 v${res.restored_from}，生成新快照 v${res.new_version} 并即时生效！`, 'ok');
      await Promise.all([loadSchema(), loadVersions()]);
      onCatalogRefresh?.();
    } catch (e) {
      onToast((e as Error).message || '回滚失败', 'err');
    } finally {
      setRollingBackId(null);
    }
  };

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">LIVE MYSQL METADATA · YAML HOT-DEPLOY · VERSION ROLLBACK</span>
          <h2>数据字典动态治理与 YAML 知识库热部署</h2>
          <p>
            直连 MySQL 生产库（实时探测 <strong>{mysqlCount}</strong> 张实表），支持动态修改表/字段语义、YAML 联动校验热部署，以及<strong>版本快照 Diff 对比与 1 秒热回滚</strong>。
          </p>
        </div>
        <div className="adm-seg">
          <button type="button" className={mode === 'tables' ? 'on' : ''} onClick={() => setMode('tables')}>
            <Database size={14} /> 表结构治理 ({tables.length})
          </button>
          <button type="button" className={mode === 'yaml' ? 'on' : ''} onClick={() => setMode('yaml')}>
            <FileCode2 size={14} /> YAML 热部署
          </button>
          <button type="button" className={mode === 'versions' ? 'on' : ''} onClick={() => setMode('versions')}>
            <History size={14} /> 版本 Diff 与回滚 ({versions.length})
          </button>
        </div>
      </div>

      {mode === 'tables' ? (
        <div className="adm-schema-split">
          <aside className="adm-card adm-table-list-card">
            <label className="adm-search">
              <Search size={14} />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索 92 张 MySQL 表名或业务域…" />
            </label>
            <div className="adm-domain-pills">
              {DOMAINS.map((d) => (
                <button
                  key={d}
                  type="button"
                  className={domainFilter === d ? 'on' : ''}
                  onClick={() => setDomainFilter(d)}
                >
                  {d}
                </button>
              ))}
            </div>
            <div className="adm-table-list">
              {filteredTables.map((t) => (
                <button
                  key={t.name}
                  type="button"
                  className={`adm-tbl-row ${t.name === selectedName ? 'on' : ''}`}
                  onClick={() => {
                    setSelectedName(t.name);
                    if (window.innerWidth <= 768) {
                      requestAnimationFrame(() => {
                        document.querySelector('.adm-schema-editor')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                      });
                    }
                  }}
                >
                  <div className="adm-tbl-row-top">
                    <code>{t.name}</code>
                    {t.has_override && <span className="adm-dot-hot" title="已热更新语义" />}
                  </div>
                  <div className="adm-tbl-row-sub">
                    <span>{t.display_name !== t.name ? t.display_name : t.domain}</span>
                    <em>{t.row_count.toLocaleString()} 行</em>
                  </div>
                  <div className="adm-tbl-row-tags">
                    <span className="adm-mini-tag">{t.domain}</span>
                    <span className="adm-mini-tag group">{t.owner_group}</span>
                  </div>
                </button>
              ))}
            </div>
          </aside>

          <section className="adm-card adm-table-editor">
            {selectedName ? (
              <>
                <div className="adm-card-head">
                  <div>
                    <h3>
                      <code>{selectedName}</code>
                      <span className="adm-pill accent">MySQL 实时字段 ({detail?.columns.length ?? 0})</span>
                    </h3>
                  </div>
                  <button type="button" className="adm-btn primary" onClick={handleSaveTable} disabled={savingTable}>
                    <Save size={14} /> {savingTable ? '正在热部署…' : '保存并热部署生效'}
                  </button>
                </div>

                <div className="adm-form-grid">
                  <label className="adm-field">
                    <span>表中文语义名称</span>
                    <input value={editDisplay} onChange={(e) => setEditDisplay(e.target.value)} placeholder="如：贷款合同主表" />
                  </label>
                  <label className="adm-field">
                    <span>所属业务域</span>
                    <select value={editDomain} onChange={(e) => setEditDomain(e.target.value)}>
                      {DOMAINS.filter((d) => d !== '全部').map((d) => (
                        <option key={d} value={d}>{d}</option>
                      ))}
                    </select>
                  </label>
                  <label className="adm-field">
                    <span>所属权限组（访问控制）</span>
                    <select value={editGroup} onChange={(e) => setEditGroup(e.target.value)}>
                      {groups.map((g) => (
                        <option key={g.code} value={g.code}>
                          {g.name} ({g.code})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="adm-field">
                    <span>所属知识库</span>
                    <select value={editKb} onChange={(e) => setEditKb(e.target.value)}>
                      {kbs.map((kb) => (
                        <option key={kb.code} value={kb.code}>
                          {kb.name} ({kb.code})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="adm-field full">
                    <span>业务口径与表说明（供 AI 语义检索增强）</span>
                    <input
                      value={editDesc}
                      onChange={(e) => setEditDesc(e.target.value)}
                      placeholder="描述该表的核心业务含义、主键粒度与常见口径约束…"
                    />
                  </label>
                </div>

                <div className="adm-col-head">
                  <h4>字段级动态语义注记（实时读取 MySQL information_schema）</h4>
                  <span>修改字段注释将热更新至语义字典，不改动物理 MySQL DDL</span>
                </div>

                {loadingDetail ? (
                  <div className="adm-empty">正在读取 MySQL 字段元数据…</div>
                ) : (
                  <div className="adm-table-wrap">
                    <table className="adm-table">
                      <thead>
                        <tr>
                          <th>字段名</th>
                          <th>MySQL 类型</th>
                          <th>约束</th>
                          <th>原始注释</th>
                          <th>热更新语义释义（可编辑）</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(detail?.columns ?? []).map((col) => (
                          <tr key={col.name}>
                            <td>
                              <code>{col.name}</code>
                            </td>
                            <td className="mono">{col.column_type}</td>
                            <td>
                              {col.key && <span className="adm-pill accent">{col.key}</span>}
                              {!col.nullable && <span className="adm-pill neutral">NOT NULL</span>}
                            </td>
                            <td className="adm-note">{col.comment || '—'}</td>
                            <td>
                              <input
                                className="adm-col-input"
                                value={colNotes[col.name] ?? ''}
                                onChange={(e) => setColNotes((prev) => ({ ...prev, [col.name]: e.target.value }))}
                                placeholder="补充业务口径/枚举说明…"
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            ) : (
              <div className="adm-empty">请从左侧选择一张 MySQL 业务表</div>
            )}
          </section>
        </div>
      ) : mode === 'yaml' ? (
        <div className="adm-yaml-wrap">
          <div className="adm-yaml-toolbar">
            <div className="adm-yaml-btns">
              <button type="button" className="adm-btn ghost" onClick={loadTemplate}>
                <Sparkles size={14} /> 载入标准模板
              </button>
              <button type="button" className="adm-btn ghost" onClick={() => fileInputRef.current?.click()}>
                <Upload size={14} /> 上传 .yaml 文件
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".yml,.yaml,text/yaml,text/plain"
                hidden
                onChange={handleUploadFile}
              />
            </div>
            <div className="adm-yaml-btns">
              <button type="button" className="adm-btn ghost" onClick={handleValidateYaml} disabled={validating}>
                <CheckCircle2 size={14} /> {validating ? '校验中…' : 'MySQL 实时校验'}
              </button>
              <button type="button" className="adm-btn primary" onClick={handleDeployYaml} disabled={deploying}>
                <Flame size={14} /> {deploying ? '正在热部署…' : '一键热部署构建知识库'}
              </button>
            </div>
          </div>

          <div className="adm-yaml-split">
            <div className="adm-card adm-yaml-editor-card">
              <div className="adm-card-head">
                <h3>YAML 知识库与指标定义</h3>
                <span className="adm-muted-tag">支持 tables / metrics / faqs 零停机热注入并自动留存快照</span>
              </div>
              <textarea
                className="adm-yaml-textarea"
                value={yamlText}
                onChange={(e) => { setYamlText(e.target.value); setYamlValid(null); setDeployResult(null); }}
                spellCheck={false}
                placeholder="在此粘贴或上传 YAML 语义配置…"
              />
            </div>

            <div className="adm-card adm-yaml-check-card">
              <div className="adm-card-head">
                <h3>MySQL 联动校验 & 热部署状态</h3>
                {yamlValid !== null && (
                  <span className={`adm-pill ${yamlValid ? 'pos' : 'warn'}`}>
                    {yamlValid ? '校验全部通过' : '存在告警项'}
                  </span>
                )}
              </div>

              {deployResult && (
                <div className="adm-deploy-banner">
                  <CheckCircle2 size={16} />
                  <div>
                    <strong>知识库「{deployResult.kb_name}」已热部署上线</strong>
                    <p>
                      表语义 {deployResult.tables_deployed} 张 · 语义指标 {deployResult.metrics_deployed} 个 · 热门 FAQ {deployResult.faqs_deployed} 条（生效时间：{deployResult.deployed_at}）
                    </p>
                  </div>
                </div>
              )}

              {warnings.length > 0 && (
                <div className="adm-warn-list">
                  {warnings.map((w, i) => (
                    <div key={i} className="adm-warn-item">
                      <AlertTriangle size={14} />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="adm-check-list">
                {checks.map((c, idx) => (
                  <div key={`${c.kind}-${c.name}-${idx}`} className={`adm-check-item ${c.ok ? 'ok' : 'fail'}`}>
                    {c.ok ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
                    <div>
                      <strong>
                        <em>{c.kind === 'table' ? '表校验' : '指标校验'}</em> {c.name}
                      </strong>
                      <span>{c.detail}</span>
                    </div>
                  </div>
                ))}
                {checks.length === 0 && (
                  <div className="adm-empty">
                    点击「MySQL 实时校验」将自动核对 YAML 中声明的每张表、每个字段及指标源表是否存在于当前 MySQL 生产库中，并拦截非只读表达式。
                  </div>
                )}
              </div>
            </div>
          </div>

          <section className="adm-card">
            <div className="adm-card-head">
              <h3>
                <Layers size={15} /> 已部署语义知识库（{kbs.length}）
              </h3>
            </div>
            <div className="adm-kb-grid">
              {kbs.map((kb) => (
                <div key={kb.code} className="adm-kb-item">
                  <div className="adm-kb-top">
                    <strong>{kb.name}</strong>
                    <span className="adm-pill accent">{kb.owner_group}</span>
                  </div>
                  <code>{kb.code}</code>
                  <p>{kb.description || 'YAML 联动热部署知识库'}</p>
                  <div className="adm-kb-meta">
                    <span>{kb.table_count} 张表 · {kb.metric_count} 指标</span>
                    <span>由 {kb.deployed_by} 部署于 {kb.deployed_at.slice(5, 16)}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      ) : (
        /* Tab 3: YAML Version Snapshots, Line Diff & 1-Click Rollback */
        <div className="adm-yaml-wrap">
          <div className="adm-two-col">
            {/* Version Timeline */}
            <section className="adm-card">
              <div className="adm-card-head">
                <h3>
                  <History size={15} /> 热部署版本快照时间线（{versions.length}）
                </h3>
                <span className="adm-muted-tag">每次热部署自动留存不可变快照</span>
              </div>
              <div className="adm-ver-list">
                {versions.map((v, idx) => (
                  <div key={v.id} className={`adm-ver-item ${idx === 0 ? 'latest' : ''}`}>
                    <div className="adm-ver-top">
                      <div>
                        <span className={`adm-pill ${idx === 0 ? 'pos' : 'accent'}`}>v{v.version_no}</span>
                        <strong>{v.kb_name}</strong>
                        <code>{v.kb_code}</code>
                      </div>
                      <span className="adm-note">{v.deployed_at.slice(5, 16)}</span>
                    </div>
                    <p className="adm-ver-summary">{v.summary}</p>
                    <div className="adm-ver-foot">
                      <span>操作人：{v.deployed_by} · {v.table_count} 表 / {v.metric_count} 指标</span>
                      <div className="adm-row-actions">
                        <button
                          type="button"
                          className="adm-mini-btn"
                          onClick={() => {
                            setYamlText(v.yaml_content);
                            setMode('yaml');
                            onToast(`已将 v${v.version_no} 载入编辑器`, 'ok');
                          }}
                        >
                          载入编辑
                        </button>
                        <button
                          type="button"
                          className="adm-mini-btn pos"
                          disabled={rollingBackId === v.id}
                          onClick={() => handleRollback(v)}
                        >
                          <RotateCcw size={12} /> {rollingBackId === v.id ? '回滚中…' : '一键热回滚'}
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* Interactive Git-Style Unified Diff Viewer */}
            <section className="adm-card">
              <div className="adm-card-head wrap">
                <h3>
                  <GitCompare size={15} /> 版本变更 Diff 对比
                </h3>
                {diffResult && (
                  <div className="adm-eval-badges">
                    <span className="adm-pill pos">+{diffResult.added} 新增行</span>
                    <span className="adm-pill neg">-{diffResult.removed} 删除行</span>
                  </div>
                )}
              </div>

              <div className="adm-diff-selectors">
                <label className="adm-field">
                  <span>基线版本（From）</span>
                  <select value={fromVerId} onChange={(e) => setFromVerId(Number(e.target.value))}>
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.kb_code} @ v{v.version_no} ({v.deployed_at.slice(5, 16)})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="adm-field">
                  <span>对比版本（To）</span>
                  <select value={toVerId} onChange={(e) => setToVerId(Number(e.target.value))}>
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.kb_code} @ v{v.version_no} ({v.deployed_at.slice(5, 16)})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="adm-diff-box ob-diff-box">
                {diffResult && diffResult.diff.length > 0 ? (
                  diffResult.diff.map((line, idx) => {
                    const cls =
                      line.startsWith('+++') || line.startsWith('---')
                        ? 'meta'
                        : line.startsWith('@@')
                          ? 'hunk'
                          : line.startsWith('+')
                            ? 'add'
                            : line.startsWith('-')
                              ? 'del'
                              : 'ctx';
                    return (
                      <div key={idx} className={`diff-line ${cls}`}>
                        <span className="diff-ln num" aria-hidden="true">
                          {idx + 1}
                        </span>
                        <span className="diff-code">{line || ' '}</span>
                      </div>
                    );
                  })
                ) : (
                  <div className="adm-empty">选择两个不同的快照版本即可查看逐行 YAML 语义变更 Diff</div>
                )}
              </div>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
