import {
  Download,
  EyeOff,
  FileText,
  History,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { downloadBlob } from '../lib/format';
import { api } from '../api';
import type { MaskRuleType, MaskingRuleItem, SecurityDashboardData } from '../types';
import { CipherText } from '../ui/CipherText';

interface Props {
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
}

const RULE_LABELS: Record<MaskRuleType, string> = {
  name_mask: '姓名遮蔽（保留首尾）',
  phone: '手机号脱敏（中四位星号）',
  bank_card: '银行卡/账号（前6后4）',
  id_card: '身份证号（前4后4）',
  partial_mask: '局部遮蔽（保留两端）',
  hash_sha256: 'SHA-256 不可逆哈希',
};

export function AdminSecurity({ onToast }: Props) {
  const [data, setData] = useState<SecurityDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);

  // Add masking rule form
  const [tableName, setTableName] = useState('customer');
  const [colName, setColName] = useState('');
  const [ruleType, setRuleType] = useState<MaskRuleType>('id_card');
  const [sampleRaw, setSampleRaw] = useState('310101199608152319');
  const [desc, setDesc] = useState('');

  // Interactive simulator
  const [simType, setSimType] = useState<MaskRuleType>('bank_card');
  const [simInput, setSimInput] = useState('6228480019283746512');
  const [simOutput, setSimOutput] = useState('622848 ********* 6512');
  const simTimerRef = useRef<number | null>(null);
  const simSeqRef = useRef(0);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.adminSecurity();
      setData(res);
    } catch (e) {
      onToast((e as Error).message || '加载安全审计中心失败', 'err');
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    load();
    return () => { if (simTimerRef.current) window.clearTimeout(simTimerRef.current); };
  }, [load]);

  const handleToggleRule = async (rule: MaskingRuleItem) => {
    try {
      await api.adminUpsertMasking({
        table_name: rule.table_name,
        column_name: rule.column_name,
        rule_type: rule.rule_type,
        exempt_groups: rule.exempt_groups,
        sample_raw: rule.sample_raw,
        description: rule.description,
        enabled: !rule.enabled,
      });
      onToast(`已${rule.enabled ? '停用' : '启用'} ${rule.table_name}.${rule.column_name} 脱敏策略`, 'ok');
      await load();
    } catch (e) {
      onToast((e as Error).message || '更新失败', 'err');
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tableName.trim() || !colName.trim()) return;
    try {
      const res = await api.adminUpsertMasking({
        table_name: tableName.trim(),
        column_name: colName.trim(),
        rule_type: ruleType,
        exempt_groups: data?.masking_rules.find((r) => r.table_name === tableName.trim() && r.column_name === colName.trim())?.exempt_groups || ['super_admin'],
        sample_raw: sampleRaw.trim() || 'SAMPLE_1234567890',
        description: desc.trim() || `${tableName}.${colName} 动态脱敏策略`,
        enabled: true,
      });
      setColName('');
      setDesc('');
      onToast(`脱敏规则已生效（预览：${res.sample_masked}）`, 'ok');
      await load();
    } catch (err) {
      onToast((err as Error).message || '新增失败', 'err');
    }
  };

  const handleDeleteRule = async (id: number) => {
    try {
      await api.adminDeleteMasking(id);
      onToast('已删除脱敏规则', 'ok');
      await load();
    } catch (err) {
      onToast((err as Error).message || '删除失败', 'err');
    }
  };

  const handleSimPreview = (nextType: MaskRuleType, nextSample: string) => {
    const clipped = nextSample.slice(0, 120);
    setSimType(nextType);
    setSimInput(clipped);
    if (simTimerRef.current) window.clearTimeout(simTimerRef.current);
    const seq = ++simSeqRef.current;
    if (!clipped.trim()) { setSimOutput(''); return; }
    simTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await api.adminMaskPreview(nextType, clipped);
        if (simSeqRef.current === seq) setSimOutput(res.masked);
      } catch (e) {
        if (simSeqRef.current === seq) onToast((e as Error).message || '脱敏预览失败', 'warn');
      }
    }, 240);
  };

  const handleExportReport = async () => {
    setExporting(true);
    try {
      const res = await api.adminExportReport();
      downloadBlob(res.filename, res.markdown, 'text/markdown;charset=utf-8;');
      onToast(`已导出完整中台治理评测报告：${res.filename}`, 'ok');
      await load();
    } catch (e) {
      onToast((e as Error).message || '导出报告失败', 'err');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">DATA MASKING POLICIES · AUDIT TRAIL · REPORT EXPORT</span>
          <h2>敏感数据脱敏策略与全链路安全审计</h2>
          <p>针对金融客户姓名、银行账号、对手方户名与手机号配置动态脱敏策略（实时联动 SQL 沙箱），完整留存中台高危操作审计日志，并支持一键导出 Markdown 治理报告。</p>
        </div>
        <div className="adm-head-actions">
          <button type="button" className="adm-btn ghost" onClick={load} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> 刷新
          </button>
          <button type="button" className="adm-btn primary" onClick={handleExportReport} disabled={exporting}>
            <Download size={14} /> {exporting ? '生成中…' : '一键导出治理评测报告 (.md)'}
          </button>
        </div>
      </div>

      {/* Live Masking Simulator */}
      <section className="adm-card ob-surface ob-surface--gold adm-sim-card">
        <div className="adm-card-head">
          <h3>
            <Sparkles size={15} /> 动态脱敏算法实时沙盒测试
          </h3>
          <span className="adm-muted-tag">密码学字符扰动解码 · 即时验证银行 PII 遮蔽效果</span>
        </div>
        <div className="adm-sim-grid">
          <label className="adm-field">
            <span>脱敏算法</span>
            <select value={simType} onChange={(e) => handleSimPreview(e.target.value as MaskRuleType, simInput)}>
              {Object.entries(RULE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
          </label>
          <label className="adm-field">
            <span>原始敏感数据（明文）</span>
            <input
              value={simInput}
              maxLength={120}
              onChange={(e) => handleSimPreview(simType, e.target.value)}
              placeholder="输入手机号、银行卡号或姓名…"
            />
          </label>
          <div className="adm-field">
            <span>脱敏输出结果（密态展示）</span>
            <div className="adm-sim-output ob-cipher-box">
              <EyeOff size={14} />
              <code>
                <CipherText text={simOutput || '—'} duration={780} />
              </code>
            </div>
          </div>
        </div>
      </section>

      {/* Masking Rules Table */}
      <section className="adm-card">
        <div className="adm-card-head wrap">
          <h3>
            <Shield size={15} /> 金融敏感字段脱敏规则（已启用 {data?.stats.enabled_rules ?? 0}/{data?.stats.total_rules ?? 0}）
          </h3>
          <span className="adm-muted-tag">实时联动「SQL 沙箱」执行结果自动脱敏</span>
        </div>

        <form className="adm-inline-form" onSubmit={handleAddRule}>
          <input value={tableName} onChange={(e) => setTableName(e.target.value)} placeholder="表名（如 customer）" className="w-sm" required />
          <input value={colName} onChange={(e) => setColName(e.target.value)} placeholder="字段名（如 id_card_no）" className="w-sm" required />
          <select value={ruleType} onChange={(e) => setRuleType(e.target.value as MaskRuleType)}>
            {Object.entries(RULE_LABELS).map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
          <input value={sampleRaw} onChange={(e) => setSampleRaw(e.target.value)} placeholder="样本明文" />
          <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="规则说明" />
          <button type="submit" className="adm-btn primary sm">
            <Plus size={13} /> 新增策略
          </button>
        </form>

        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>表 · 字段</th>
                <th>脱敏算法</th>
                <th>实时效果对比（明文 → 脱敏）</th>
                <th>明文豁免组</th>
                <th>状态</th>
                <th className="num">操作</th>
              </tr>
            </thead>
            <tbody>
              {(data?.masking_rules ?? []).map((r) => (
                <tr key={r.id}>
                  <td>
                    <div className="adm-cell-title">
                      <code>{r.table_name}.{r.column_name}</code>
                      <span>{r.description}</span>
                    </div>
                  </td>
                  <td><span className="adm-pill neutral">{RULE_LABELS[r.rule_type] || r.rule_type}</span></td>
                  <td>
                    <div className="adm-mask-compare">
                      <span className="raw">{r.sample_raw}</span>
                      <span>→</span>
                      <code className="masked">{r.sample_masked}</code>
                    </div>
                  </td>
                  <td>
                    <div className="adm-tag-row">
                      {r.exempt_groups.map((g) => (
                        <span key={g} className="adm-mini-tag group">{g}</span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <button
                      type="button"
                      className={`adm-pill ${r.enabled ? 'pos' : 'neutral'}`}
                      onClick={() => handleToggleRule(r)}
                    >
                      <ShieldCheck size={11} /> {r.enabled ? '生效中' : '已停用'}
                    </button>
                  </td>
                  <td className="num">
                    <button type="button" className="adm-icon-del" onClick={() => handleDeleteRule(r.id)} title="删除规则">
                      <Trash2 size={14} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Audit Trail */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>
            <History size={15} /> 全量中台操作安全审计日志（近 {data?.audit_logs.length ?? 0} 条）
          </h3>
          <span className="adm-muted-tag">
            <FileText size={12} /> 覆盖 YAML 热部署 / 回滚 / SQL 沙箱 / 脱敏变更 / 飞轮沉淀 / 报告导出
          </span>
        </div>

        <div className="adm-table-wrap">
          <table className="adm-table compact">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作人</th>
                <th>动作类型</th>
                <th>操作对象</th>
                <th>审计明细</th>
              </tr>
            </thead>
            <tbody>
              {(data?.audit_logs ?? []).map((a) => (
                <tr key={a.id}>
                  <td className="mono">{(a.created_at || '').slice(5) || '—'}</td>
                  <td><strong>{a.actor}</strong></td>
                  <td>
                    <span className={`adm-pill ${a.action.includes('rollback') ? 'warn' : a.action.includes('security') ? 'pos' : 'accent'}`}>
                      {a.action}
                    </span>
                  </td>
                  <td><code>{a.target}</code></td>
                  <td className="adm-note">{a.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
