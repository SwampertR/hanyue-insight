import { motion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Bookmark,
  Check,
  Minus,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import { useState } from 'react';
import type { Answer, Followup, Kpi, ThemeName } from '../types';
import { DataPanel } from './DataPanel';
import { TraceBar } from './TraceBar';

interface Props {
  answer: Answer;
  question: string;
  theme: ThemeName;
  starred: boolean;
  feedback?: 'up' | 'down';
  onStar: () => void;
  onFollowup: (item: Followup) => void;
  onFeedback?: (helpful: boolean, tags: string[], comment: string) => Promise<boolean> | boolean;
}

const NEG_TAGS = ['口径偏差', 'SQL 有误', '图表不清', '响应偏慢', '数据缺失'];

function Sparkline({ values, good = true }: { values: number[]; good?: boolean }) {
  if (values.length < 2) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const w = 68;
  const h = 24;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - 3 - ((v - min) / span) * (h - 6)}`).join(' ');
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className={`spark ${good ? 'good' : 'bad'}`} aria-hidden="true">
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function KpiCard({ kpi }: { kpi: Kpi }) {
  const tone = kpi.delta ? (kpi.delta.good ? 'pos' : 'neg') : '';
  return (
    <div className="kpi-card">
      <div className="kpi-top">
        <span className="kpi-label">{kpi.label}</span>
        {kpi.delta && (
          <span className={`kpi-delta ${tone}`}>
            {kpi.delta.dir === 'up' ? <ArrowUpRight size={12} /> : kpi.delta.dir === 'down' ? <ArrowDownRight size={12} /> : <Minus size={12} />}
            {kpi.delta.text}
          </span>
        )}
      </div>
      <div className="kpi-main">
        <div className="kpi-val-wrap">
          <strong className="kpi-val">{kpi.value}</strong>
          {kpi.unit && <span className="kpi-unit">{kpi.unit}</span>}
        </div>
        {kpi.trend && <Sparkline values={kpi.trend} good={kpi.delta ? kpi.delta.good : true} />}
      </div>
      {kpi.hint && <span className="kpi-hint">{kpi.hint}</span>}
    </div>
  );
}

/** Renders simple **bold** emphasis safely without innerHTML. */
function RichLine({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith('**') && part.endsWith('**') ? <strong key={i}>{part.slice(2, -2)}</strong> : <span key={i}>{part}</span>,
      )}
    </>
  );
}

export function AnswerCard({ answer, theme, starred, feedback, onStar, onFollowup, onFeedback }: Props) {
  const [showNegForm, setShowNegForm] = useState(false);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleThumb = async (helpful: boolean) => {
    if (!onFeedback || feedback || submitting) return;
    if (!helpful) {
      setShowNegForm(true);
      return;
    }
    setSubmitting(true);
    try {
      await onFeedback(true, ['口径精准'], '');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitNeg = async () => {
    if (!onFeedback || submitting) return;
    setSubmitting(true);
    try {
      const ok = await onFeedback(false, selectedTags.length ? selectedTags : ['需进一步核验'], comment.trim());
      if (ok) setShowNegForm(false);
    } finally {
      setSubmitting(false);
    }
  };

  const toggleTag = (tag: string) => {
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]));
  };

  return (
    <motion.article
      className="answer-card"
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
    >
      <TraceBar trace={answer.trace} />

      <div className="answer-body">
        <header className="answer-head">
          <div>
            <h3>{answer.title}</h3>
            <div className="answer-tags">
              {answer.tags.map((t) => (
                <span key={t} className="tag-chip">
                  {t}
                </span>
              ))}
            </div>
          </div>
          <button
            type="button"
            className={`star-btn ${starred ? 'on' : ''}`}
            onClick={onStar}
            title={starred ? '取消收藏查询' : '收藏到常用查询'}
            aria-label={starred ? '取消收藏' : '收藏查询'}
          >
            <Bookmark size={15} fill={starred ? 'currentColor' : 'none'} />
            <span>{starred ? '已收藏' : '收藏'}</span>
          </button>
        </header>

        {answer.kpis.length > 0 && (
          <div className="kpi-grid">
            {answer.kpis.map((kpi) => (
              <KpiCard key={kpi.label} kpi={kpi} />
            ))}
          </div>
        )}

        <DataPanel
          title={answer.title}
          chart={answer.chart}
          table={answer.table}
          theme={theme}
          exportable={answer.exportable}
          fileName={answer.fileName}
        />

        {answer.insights.length > 0 && (
          <section className="insight-box">
            <div className="insight-head">
              <Sparkles size={14} />
              <span>经营洞察总结</span>
            </div>
            <ul>
              {answer.insights.map((line, i) => (
                <li key={i}>
                  <RichLine text={line} />
                </li>
              ))}
            </ul>
          </section>
        )}

        {answer.warnings.length > 0 && (
          <div className="warning-box" role="note">
            <AlertTriangle size={14} />
            <div>
              {answer.warnings.map((w, i) => (
                <p key={i}>{w}</p>
              ))}
            </div>
          </div>
        )}

        {answer.followups.length > 0 && (
          <footer className="followup-bar">
            <span className="followup-label">猜你想继续问</span>
            <div className="followup-list">
              {answer.followups.map((item) => (
                <button key={item.label} type="button" className="followup-pill" onClick={() => onFollowup(item)}>
                  <span>{item.label}</span>
                  <ArrowUpRight size={13} />
                </button>
              ))}
            </div>
          </footer>
        )}

        {onFeedback && (
          <div className="fb-bar">
            {feedback ? (
              <span className="fb-done">
                <Check size={13} />
                {feedback === 'up' ? '已标记为有帮助 · 感谢您的评价' : '已收录改进反馈 · 将同步至中台质量中心'}
              </span>
            ) : (
              <div className="fb-row">
                <span className="fb-prompt">这个回答对您有帮助吗？</span>
                <div className="fb-actions">
                  <button
                    type="button"
                    className="fb-btn"
                    onClick={() => handleThumb(true)}
                    disabled={submitting}
                    title="回答有帮助"
                  >
                    <ThumbsUp size={13} /> 有帮助
                  </button>
                  <button
                    type="button"
                    className={`fb-btn ${showNegForm ? 'on' : ''}`}
                    onClick={() => handleThumb(false)}
                    disabled={submitting}
                    title="需要改进"
                  >
                    <ThumbsDown size={13} /> 需改进
                  </button>
                </div>
              </div>
            )}

            {showNegForm && !feedback && (
              <div className="fb-neg-panel">
                <div className="fb-tags">
                  {NEG_TAGS.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className={`fb-tag ${selectedTags.includes(tag) ? 'on' : ''}`}
                      onClick={() => toggleTag(tag)}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
                <div className="fb-neg-submit">
                  <input
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="补充具体口径或期望结果（可选）…"
                  />
                  <button type="button" className="adm-btn primary sm" onClick={handleSubmitNeg} disabled={submitting}>
                    提交反馈
                  </button>
                  <button type="button" className="adm-btn ghost sm" onClick={() => setShowNegForm(false)}>
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </motion.article>
  );
}
