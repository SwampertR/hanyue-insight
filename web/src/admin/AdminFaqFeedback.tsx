import {
  ArrowUpRight,
  Flame,
  Pin,
  Plus,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { CatalogMetric, FeedbackItem, GovFaqItem } from '../types';

interface Props {
  metrics: CatalogMetric[];
  onAsk: (question: string) => void;
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
  onFaqRefresh?: () => void;
}

export function AdminFaqFeedback({ metrics, onAsk, onToast, onFaqRefresh }: Props) {
  const [faqs, setFaqs] = useState<GovFaqItem[]>([]);
  const [feedbacks, setFeedbacks] = useState<FeedbackItem[]>([]);
  const [fbFilter, setFbFilter] = useState<'all' | 'up' | 'down'>('all');

  // Add FAQ form
  const [question, setQuestion] = useState('');
  const [metricCode, setMetricCode] = useState('');
  const [category, setCategory] = useState('高频问数');
  const [pinned, setPinned] = useState(true);
  const [addingFaq, setAddingFaq] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api.adminFaqs();
      setFaqs(res.faqs);
      setFeedbacks(res.feedbacks);
    } catch (e) {
      onToast((e as Error).message || '加载 FAQ 与反馈失败', 'err');
    }
  }, [onToast]);

  useEffect(() => {
    load();
  }, [load]);

  const handleAddFaq = async (e: React.FormEvent) => {
    e.preventDefault();
    if (addingFaq || !question.trim()) return;
    setAddingFaq(true);
    try {
      await api.adminUpsertFaq({
        question: question.trim(),
        metric_code: metricCode,
        category: category.trim() || '高频问数',
        pinned,
        enabled: true,
      });
      setQuestion('');
      setMetricCode('');
      onToast('热门 FAQ 已热更新上线', 'ok');
      await load();
      onFaqRefresh?.();
    } catch (err) {
      onToast((err as Error).message || '保存 FAQ 失败', 'err');
    } finally {
      setAddingFaq(false);
    }
  };

  const handleTogglePin = async (item: GovFaqItem) => {
    try {
      await api.adminUpsertFaq({
        question: item.question,
        metric_code: item.metric_code,
        category: item.category,
        pinned: !item.pinned,
        enabled: Boolean(item.enabled),
      });
      onToast(item.pinned ? '已取消置顶' : '已置顶至首页推荐', 'ok');
      await load();
      onFaqRefresh?.();
    } catch (err) {
      onToast((err as Error).message || '更新失败', 'err');
    }
  };

  const handleDeleteFaq = async (id: number) => {
    try {
      await api.adminDeleteFaq(id);
      onToast('已删除 FAQ', 'ok');
      await load();
      onFaqRefresh?.();
    } catch (err) {
      onToast((err as Error).message || '删除失败', 'err');
    }
  };

  const handlePromoteFeedback = async (fb: FeedbackItem) => {
    try {
      await api.adminUpsertFaq({
        question: fb.question,
        metric_code: fb.metric_code || '',
        category: '用户高赞沉淀',
        pinned: false,
        enabled: true,
      });
      onToast(`已将「${fb.question}」沉淀为热门 FAQ`, 'ok');
      await load();
      onFaqRefresh?.();
    } catch (err) {
      onToast((err as Error).message || '沉淀失败', 'err');
    }
  };

  const filteredFeedbacks = feedbacks.filter((fb) => {
    if (fbFilter === 'up') return fb.helpful === 1;
    if (fbFilter === 'down') return fb.helpful === 0;
    return true;
  });

  const helpfulCount = feedbacks.filter((f) => f.helpful === 1).length;
  const helpfulRate = feedbacks.length ? ((helpfulCount / feedbacks.length) * 100).toFixed(1) : '100.0';

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">HOT FAQ OPERATIONS & QUALITY FEEDBACK LOOP</span>
          <h2>热门 FAQ 运营与回答满意度闭环</h2>
          <p>动态编排首页高频金融问数榜单，追踪每条回答的 👍/👎 满意度与问题标签，支持一键将优质问答沉淀为标准 FAQ。</p>
        </div>
        <div className="adm-eval-badges">
          <span className="adm-pill accent">在线 FAQ {faqs.filter((f) => Boolean(f.enabled)).length} 条</span>
          <span className="adm-pill pos">回答好评率 {helpfulRate}%</span>
        </div>
      </div>

      {/* Hot FAQ Management */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>
            <Flame size={15} /> 热门 FAQ 榜单管理（热部署直达）
          </h3>
        </div>

        <form className="adm-inline-form" onSubmit={handleAddFaq}>
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="输入高频金融问句（如：当前理财持仓规模是多少）"
            required
          />
          <select value={metricCode} onChange={(e) => setMetricCode(e.target.value)}>
            <option value="">（自动路由 / 绑定语义指标）</option>
            {metrics.map((m) => (
              <option key={m.code} value={m.code}>
                {m.name} ({m.code})
              </option>
            ))}
          </select>
          <input
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            placeholder="业务分类"
            className="w-sm"
          />
          <label className="adm-check-inline">
            <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
            <span>置顶</span>
          </label>
          <button type="submit" className="adm-btn primary" disabled={addingFaq}>
            <Plus size={14} /> {addingFaq ? '发布中…' : '发布 FAQ'}
          </button>
        </form>

        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>问题内容</th>
                <th>绑定指标</th>
                <th>业务分类</th>
                <th className="num">热度点击</th>
                <th>状态</th>
                <th className="num">操作</th>
              </tr>
            </thead>
            <tbody>
              {faqs.map((item) => (
                <tr key={item.id}>
                  <td>
                    <div className="adm-cell-title">
                      <strong>{item.question}</strong>
                      <span>更新于 {(item.updated_at || '').slice(5, 16) || '—'} · {item.created_by || 'system'}</span>
                    </div>
                  </td>
                  <td><code>{item.metric_code || 'AUTO'}</code></td>
                  <td><span className="adm-pill neutral">{item.category}</span></td>
                  <td className="num"><strong>{item.hit_count}</strong></td>
                  <td>
                    {item.pinned ? (
                      <span className="adm-pill accent">已置顶</span>
                    ) : (
                      <span className="adm-pill neutral">常规</span>
                    )}
                  </td>
                  <td className="num">
                    <div className="adm-row-actions">
                      <button type="button" className="adm-mini-btn" onClick={() => onAsk(item.question)} title="立即试问">
                        <ArrowUpRight size={13} /> 试问
                      </button>
                      <button
                        type="button"
                        className={`adm-mini-btn ${item.pinned ? 'on' : ''}`}
                        onClick={() => handleTogglePin(item)}
                        title="切换置顶"
                      >
                        <Pin size={13} />
                      </button>
                      <button type="button" className="adm-icon-del" onClick={() => handleDeleteFaq(item.id)} title="删除">
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Feedback Loop */}
      <section className="adm-card">
        <div className="adm-card-head wrap">
          <h3>
            <Sparkles size={15} /> 回答是否有帮助 · 用户反馈队列（{filteredFeedbacks.length}）
          </h3>
          <div className="adm-seg">
            <button type="button" className={fbFilter === 'all' ? 'on' : ''} onClick={() => setFbFilter('all')}>
              全部 ({feedbacks.length})
            </button>
            <button type="button" className={fbFilter === 'up' ? 'on' : ''} onClick={() => setFbFilter('up')}>
              👍 有帮助 ({helpfulCount})
            </button>
            <button type="button" className={fbFilter === 'down' ? 'on' : ''} onClick={() => setFbFilter('down')}>
              👎 需改进 ({feedbacks.length - helpfulCount})
            </button>
          </div>
        </div>

        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>反馈时间</th>
                <th>用户</th>
                <th>问数问题</th>
                <th>评价</th>
                <th>标签与备注</th>
                <th className="num">知识闭环</th>
              </tr>
            </thead>
            <tbody>
              {filteredFeedbacks.map((fb) => (
                <tr key={fb.id}>
                  <td className="mono">{(fb.created_at || '').slice(5) || '—'}</td>
                  <td><strong>{fb.username}</strong></td>
                  <td>
                    <div className="adm-cell-title">
                      <strong>{fb.question}</strong>
                      {fb.metric_code && <code>{fb.metric_code}</code>}
                    </div>
                  </td>
                  <td>
                    {fb.helpful ? (
                      <span className="adm-pill pos">
                        <ThumbsUp size={12} /> 有帮助
                      </span>
                    ) : (
                      <span className="adm-pill neg">
                        <ThumbsDown size={12} /> 需改进
                      </span>
                    )}
                  </td>
                  <td>
                    <div className="adm-tag-row">
                      {(fb.tags ?? []).map((t) => (
                        <span key={t} className="adm-mini-tag">{t}</span>
                      ))}
                      {fb.comment && <span className="adm-note">{fb.comment}</span>}
                    </div>
                  </td>
                  <td className="num">
                    <button type="button" className="adm-mini-btn" onClick={() => handlePromoteFeedback(fb)}>
                      沉淀为 FAQ
                    </button>
                  </td>
                </tr>
              ))}
              {filteredFeedbacks.length === 0 && (
                <tr>
                  <td colSpan={6} className="adm-empty">
                    暂无该筛选条件下的用户评价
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
