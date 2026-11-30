import {
  CheckCircle2,
  Clock,
  KeyRound,
  Send,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../api';
import type { GovGroup, GovProfile } from '../types';

interface Props {
  profile: GovProfile | null;
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
  onRefresh: () => void;
}

export function MyRequestsView({ profile, onToast, onRefresh }: Props) {
  const [groups, setGroups] = useState<GovGroup[]>([]);
  const [branches, setBranches] = useState<string[]>([]);
  const [targetType, setTargetType] = useState<'group' | 'branch' | 'table'>('group');
  const [targetValue, setTargetValue] = useState('credit_risk');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    Promise.allSettled([api.govGroups(), api.govBranches()]).then(([g, b]) => {
      if (g.status === 'fulfilled') setGroups(g.value.groups.filter((x) => x.code !== 'super_admin'));
      if (b.status === 'fulfilled') setBranches(b.value.branches);
    });
  }, []);

  const handleTypeChange = (next: 'group' | 'branch' | 'table') => {
    setTargetType(next);
    if (next === 'group') setTargetValue(groups[0]?.code || 'credit_risk');
    else if (next === 'branch') setTargetValue(branches[0] || '上海分行');
    else setTargetValue('loan_contract');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetValue.trim()) return;
    setSubmitting(true);
    try {
      const res = await api.createPermissionRequest({
        target_type: targetType,
        target_value: targetValue.trim(),
        reason: reason.trim() || '业务分析需要申请访问权限',
      });
      onToast(res.message || '申请已提交，等待管理员 yuehan 审批', 'ok');
      setReason('');
      onRefresh();
    } catch (err) {
      onToast((err as Error).message || '提交失败', 'err');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">SELF-SERVICE ACCESS REQUEST</span>
          <h2>我的权限与审批进度</h2>
          <p>新注册账号默认享有只读试用权限，可在线申请机构数据范围、业务权限组或单表权限，由超级管理员 <strong>yuehan</strong> 审批后即时生效。</p>
        </div>
      </div>

      {/* Current permissions summary */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>
            <ShieldAlert size={15} /> 当前账号权限画像
          </h3>
          <span className={`adm-pill ${profile?.role === 'viewer' ? 'warn' : 'pos'}`}>
            {profile?.role === 'viewer' ? '只读试用（viewer）' : profile?.role || '试用'}
          </span>
        </div>
        <div className="adm-profile-grid">
          <div>
            <span>分配机构范围</span>
            <strong>{profile?.branch || '尚未分配（仅支持全行热门 FAQ 与演示数据）'}</strong>
          </div>
          <div>
            <span>已加入权限组</span>
            <div className="adm-tag-row">
              {(profile?.groups ?? ['trial_readonly']).map((g) => (
                <span key={g} className="adm-pill accent">{g}</span>
              ))}
            </div>
          </div>
          <div>
            <span>已特批表权限</span>
            <strong>{profile?.direct_tables.length ? profile.direct_tables.join(', ') : '暂无单表特批'}</strong>
          </div>
        </div>
      </section>

      {/* New request form */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>
            <KeyRound size={15} /> 发起新权限申请
          </h3>
        </div>
        <form className="adm-inline-form" onSubmit={handleSubmit}>
          <select value={targetType} onChange={(e) => handleTypeChange(e.target.value as 'group' | 'branch' | 'table')}>
            <option value="group">申请业务权限组</option>
            <option value="branch">申请机构数据范围</option>
            <option value="table">申请单表访问权限</option>
          </select>

          {targetType === 'group' ? (
            <select value={targetValue} onChange={(e) => setTargetValue(e.target.value)}>
              {groups.map((g) => (
                <option key={g.code} value={g.code}>
                  {g.name} ({g.code})
                </option>
              ))}
            </select>
          ) : targetType === 'branch' ? (
            <select value={targetValue} onChange={(e) => setTargetValue(e.target.value)}>
              {branches.map((b) => (
                <option key={b} value={b}>{b}</option>
              ))}
            </select>
          ) : (
            <input
              value={targetValue}
              onChange={(e) => setTargetValue(e.target.value)}
              placeholder="输入表名，如 loan_contract"
              required
            />
          )}

          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="填写申请理由（如：信贷资产质量复盘分析）"
          />
          <button type="submit" className="adm-btn primary" disabled={submitting}>
            <Send size={14} /> {submitting ? '提交中…' : '提交审批'}
          </button>
        </form>
      </section>

      {/* History */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>我的申请记录（{profile?.my_requests.length ?? 0}）</h3>
        </div>
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>申请时间</th>
                <th>申请类型</th>
                <th>申请对象</th>
                <th>理由</th>
                <th>状态</th>
                <th>审批结果说明</th>
              </tr>
            </thead>
            <tbody>
              {(profile?.my_requests ?? []).map((r) => (
                <tr key={r.id}>
                  <td className="mono">{r.created_at.slice(5, 16)}</td>
                  <td>
                    <span className="adm-pill neutral">
                      {r.target_type === 'table' ? '数据表' : r.target_type === 'group' ? '权限组' : '机构范围'}
                    </span>
                  </td>
                  <td><code>{r.target_value}</code></td>
                  <td className="adm-note">{r.reason}</td>
                  <td>
                    <span className={`adm-pill ${r.status === 'pending' ? 'warn' : r.status === 'approved' ? 'pos' : 'neg'}`}>
                      {r.status === 'pending' ? (
                        <><Clock size={11} /> 待审批</>
                      ) : r.status === 'approved' ? (
                        <><CheckCircle2 size={11} /> 已通过</>
                      ) : (
                        <><XCircle size={11} /> 已驳回</>
                      )}
                    </span>
                  </td>
                  <td className="adm-note">{r.review_note || (r.status === 'pending' ? '等待管理员 yuehan 审批' : '—')}</td>
                </tr>
              ))}
              {(!profile || profile.my_requests.length === 0) && (
                <tr>
                  <td colSpan={6} className="adm-empty">
                    尚未发起权限申请。您可在上方直接提交，或在「数据字典」中点击具体表旁的「申请权限」。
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
