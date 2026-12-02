import {
  CheckCircle2,
  ClipboardCheck,
  Plus,
  Save,
  Shield,
  Users,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { AdminUserItem, GovGroup, PermissionRequestItem } from '../types';

interface Props {
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
  onProfileRefresh?: () => void;
}

interface UserDraft {
  status: 'active' | 'disabled';
  role: 'viewer' | 'analyst' | 'admin';
  branch: string;
  groups: string[];
}

export function AdminRbac({ onToast, onProfileRefresh }: Props) {
  const [users, setUsers] = useState<AdminUserItem[]>([]);
  const [drafts, setDrafts] = useState<Record<number, UserDraft>>({});
  const [groups, setGroups] = useState<GovGroup[]>([]);
  const [branches, setBranches] = useState<string[]>([]);
  const [requests, setRequests] = useState<PermissionRequestItem[]>([]);
  const [reviewNotes, setReviewNotes] = useState<Record<number, string>>({});
  const [savingUser, setSavingUser] = useState<number | null>(null);
  const [reviewingId, setReviewingId] = useState<number | null>(null);

  // Create group form
  const [gCode, setGCode] = useState('');
  const [gName, setGName] = useState('');
  const [gDesc, setGDesc] = useState('');
  const [gPatterns, setGPatterns] = useState('loan_*, overdue_*');

  const load = useCallback(async () => {
    try {
      const [uRes, gRes, bRes, rRes] = await Promise.all([
        api.adminUsers(),
        api.govGroups(),
        api.govBranches(),
        api.adminRequests(),
      ]);
      setUsers(uRes.users);
      const nextDrafts: Record<number, UserDraft> = {};
      for (const u of uRes.users) {
        nextDrafts[u.id] = {
          status: u.status,
          role: u.role,
          branch: u.branch || '',
          groups: [...u.groups],
        };
      }
      setDrafts(nextDrafts);
      setGroups(gRes.groups);
      setBranches(bRes.branches);
      setRequests(rRes.requests);
    } catch (e) {
      onToast((e as Error).message || '加载权限中心失败', 'err');
    }
  }, [onToast]);

  useEffect(() => {
    load();
  }, [load]);

  const handleSaveUser = async (u: AdminUserItem) => {
    const d = drafts[u.id];
    if (!d) return;
    setSavingUser(u.id);
    try {
      await api.adminUpdateUser(u.id, {
        status: d.status,
        role: d.role,
        branch: d.branch || null,
        groups: d.groups,
      });
      setUsers((prev) => prev.map((it) => (it.id === u.id ? { ...it, status: d.status, role: d.role, branch: d.branch || null, groups: [...d.groups] } : it)));
      onToast(`已更新账号 ${u.username} 的角色、机构与权限组`, 'ok');
      onProfileRefresh?.();
    } catch (e) {
      onToast((e as Error).message || '更新账号权限失败', 'err');
    } finally {
      setSavingUser(null);
    }
  };

  const toggleUserGroup = (userId: number, code: string) => {
    setDrafts((prev) => {
      const cur = prev[userId];
      if (!cur) return prev;
      const exists = cur.groups.includes(code);
      const nextGroups = exists ? cur.groups.filter((g) => g !== code) : [...cur.groups, code];
      return { ...prev, [userId]: { ...cur, groups: nextGroups } };
    });
  };

  const handleReview = async (req: PermissionRequestItem, action: 'approve' | 'reject') => {
    if (reviewingId === req.id) return;
    setReviewingId(req.id);
    try {
      await api.adminReviewRequest(req.id, {
        action,
        review_note: reviewNotes[req.id] || (action === 'approve' ? '管理员已审批通过并自动授予访问权限' : '暂不满足当前业务范围'),
      });
      onToast(
        action === 'approve'
          ? `已批准 ${req.username} 的 ${req.target_value} 权限申请并即时生效`
          : `已驳回 ${req.username} 的权限申请`,
        action === 'approve' ? 'ok' : 'warn',
      );
      await load();
      onProfileRefresh?.();
    } catch (e) {
      onToast((e as Error).message || '审批失败', 'err');
    } finally {
      setReviewingId(null);
    }
  };

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    const normCode = gCode.trim().toLowerCase();
    if (!normCode || !gName.trim()) return;
    if (!/^[a-z][a-z0-9_]{2,31}$/.test(normCode)) {
      onToast('权限组编码需以小写字母开头，3-32 位小写字母/数字/下划线', 'warn');
      return;
    }
    try {
      const patterns = gPatterns
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await api.adminUpsertGroup({
        code: normCode,
        name: gName.trim(),
        description: gDesc.trim(),
        table_patterns: patterns.length ? patterns : ['dim_*'],
        permissions: ['query:group', 'dict:read'],
      });
      setGCode('');
      setGName('');
      setGDesc('');
      onToast('已创建/更新权限组', 'ok');
      await load();
    } catch (err) {
      onToast((err as Error).message || '保存权限组失败', 'err');
    }
  };

  const pendingCount = requests.filter((r) => r.status === 'pending').length;

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">RBAC ACCESS CONTROL & APPROVAL WORKFLOW</span>
          <h2>账号权限分配、权限组与审批中心</h2>
          <p>
            超级管理员拥有全部数据域与审批权限；新注册用户默认归属 <code>trial_readonly</code> 只读试用组，需经审批或手工授权后方可访问敏感金融表。
          </p>
        </div>
        <div className="adm-eval-badges">
          <span className={`adm-pill ${pendingCount > 0 ? 'warn' : 'pos'}`}>待审批 {pendingCount} 条</span>
          <span className="adm-pill accent">权限组 {groups.length} 个</span>
          <span className="adm-pill neutral">注册账号 {users.length} 个</span>
        </div>
      </div>

      {/* 1. Approval Queue */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>
            <ClipboardCheck size={15} /> 表/权限组申请审批队列
          </h3>
          <span className="adm-muted-tag">通过后自动写入用户授权表并即时生效</span>
        </div>
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>申请人</th>
                <th>申请类型</th>
                <th>目标对象</th>
                <th>申请理由</th>
                <th>状态</th>
                <th>审批备注 / 操作</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id}>
                  <td>
                    <div className="adm-cell-title">
                      <strong>{r.username}</strong>
                      <span>{(r.created_at || '').slice(5, 16) || '—'}</span>
                    </div>
                  </td>
                  <td>
                    <span className="adm-pill neutral">
                      {r.target_type === 'table'
                        ? '数据表'
                        : r.target_type === 'group'
                          ? '权限组'
                          : r.target_type === 'branch'
                            ? '机构范围'
                            : '角色升级'}
                    </span>
                  </td>
                  <td><code>{r.target_value}</code></td>
                  <td className="adm-note">{r.reason}</td>
                  <td>
                    <span className={`adm-pill ${r.status === 'pending' ? 'warn' : r.status === 'approved' ? 'pos' : 'neg'}`}>
                      {r.status === 'pending' ? '待审批' : r.status === 'approved' ? '已通过' : '已驳回'}
                    </span>
                  </td>
                  <td>
                    {r.status === 'pending' ? (
                      <div className="adm-approve-bar">
                        <input
                          value={reviewNotes[r.id] ?? ''}
                          onChange={(e) => setReviewNotes((prev) => ({ ...prev, [r.id]: e.target.value }))}
                          placeholder="审批意见（可选）"
                        />
                        <button type="button" className="adm-mini-btn pos" disabled={reviewingId === r.id} onClick={() => handleReview(r, 'approve')}>
                          <CheckCircle2 size={13} /> 通过
                        </button>
                        <button type="button" className="adm-mini-btn neg" disabled={reviewingId === r.id} onClick={() => handleReview(r, 'reject')}>
                          <XCircle size={13} /> 驳回
                        </button>
                      </div>
                    ) : (
                      <span className="adm-note">
                        {r.reviewer} · {r.review_note || '已处理'}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
              {requests.length === 0 && (
                <tr>
                  <td colSpan={6} className="adm-empty">
                    暂无权限申请记录（非管理员用户在「数据字典」点击「申请权限」后会实时出现在这里）
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 2. User Permission Management */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>
            <Users size={15} /> 注册账号与多权限组分配
          </h3>
          <span className="adm-muted-tag">可动态切换角色、机构范围与表权限组</span>
        </div>

        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>账号</th>
                <th>角色</th>
                <th>状态</th>
                <th>机构数据范围（MySQL dim_branch）</th>
                <th>所属权限组（点击切换）</th>
                <th className="num">保存</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const d = drafts[u.id];
                if (!d) return null;
                return (
                  <tr key={u.id}>
                    <td>
                      <div className="adm-cell-title">
                        <strong>{u.username}</strong>
                        {u.direct_tables.length > 0 && (
                          <span>特批表：{u.direct_tables.slice(0, 3).join(', ')}{u.direct_tables.length > 3 ? '…' : ''}</span>
                        )}
                      </div>
                    </td>
                    <td>
                      <select
                        value={d.role}
                        onChange={(e) =>
                          setDrafts((prev) => ({
                            ...prev,
                            [u.id]: { ...d, role: e.target.value as UserDraft['role'] },
                          }))
                        }
                      >
                        <option value="viewer">viewer（只读试用）</option>
                        <option value="analyst">analyst（业务分析师）</option>
                        <option value="admin">admin（超级管理员）</option>
                      </select>
                    </td>
                    <td>
                      <select
                        value={d.status}
                        onChange={(e) =>
                          setDrafts((prev) => ({
                            ...prev,
                            [u.id]: { ...d, status: e.target.value as UserDraft['status'] },
                          }))
                        }
                      >
                        <option value="active">正常启用</option>
                        <option value="disabled">已停用</option>
                      </select>
                    </td>
                    <td>
                      <select
                        value={d.branch}
                        onChange={(e) =>
                          setDrafts((prev) => ({
                            ...prev,
                            [u.id]: { ...d, branch: e.target.value },
                          }))
                        }
                      >
                        <option value="">（未分配 · 试用受限）</option>
                        {branches.map((b) => (
                          <option key={b} value={b}>{b}</option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <div className="adm-chip-picker">
                        {groups.map((g) => {
                          const on = d.groups.includes(g.code);
                          return (
                            <button
                              key={g.code}
                              type="button"
                              className={`adm-chip ${on ? 'on' : ''}`}
                              onClick={() => toggleUserGroup(u.id, g.code)}
                              title={g.description}
                            >
                              {g.name}
                            </button>
                          );
                        })}
                      </div>
                    </td>
                    <td className="num">
                      <button
                        type="button"
                        className="adm-btn primary sm"
                        onClick={() => handleSaveUser(u)}
                        disabled={savingUser === u.id}
                      >
                        <Save size={13} /> {savingUser === u.id ? '保存中' : '生效'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* 3. Permission Groups Definition */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>
            <Shield size={15} /> 权限组与表归属规则
          </h3>
        </div>

        <div className="adm-group-grid">
          {groups.map((g) => (
            <div key={g.code} className="adm-group-card">
              <div className="adm-group-top">
                <strong>{g.name}</strong>
                <code>{g.code}</code>
              </div>
              <p>{g.description}</p>
              <div className="adm-group-pats">
                <span>表通配规则：</span>
                {g.table_patterns.map((p) => (
                  <code key={p}>{p}</code>
                ))}
              </div>
            </div>
          ))}
        </div>

        <form className="adm-inline-form mt-12" onSubmit={handleCreateGroup}>
          <input value={gCode} onChange={(e) => setGCode(e.target.value)} placeholder="组编码（小写字母，如 audit_team）" required />
          <input value={gName} onChange={(e) => setGName(e.target.value)} placeholder="权限组名称（如 内审合规组）" required />
          <input value={gPatterns} onChange={(e) => setGPatterns(e.target.value)} placeholder="表规则（逗号分隔，如 risk_*, aml_*）" />
          <input value={gDesc} onChange={(e) => setGDesc(e.target.value)} placeholder="职责说明" />
          <button type="submit" className="adm-btn ghost">
            <Plus size={14} /> 新建权限组
          </button>
        </form>
      </section>
    </div>
  );
}
