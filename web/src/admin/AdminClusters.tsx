import * as echarts from 'echarts';
import {
  CheckCircle2,
  FileCode2,
  Flame,
  Lightbulb,
  PlusCircle,
  Radar,
  RefreshCw,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { ClusterDashboardData, KnowledgeGapItem, ThemeName } from '../types';

interface Props {
  theme: ThemeName;
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
  onOpenYamlDraft?: (yamlText: string) => void;
}

export function AdminClusters({ theme, onToast, onOpenYamlDraft }: Props) {
  const [data, setData] = useState<ClusterDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState<string | null>(null);
  const chartRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.adminClusters();
      setData(res);
    } catch (e) {
      onToast((e as Error).message || '加载问题聚类失败', 'err');
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const el = chartRef.current;
    if (!el || !data || data.clusters.length === 0) return;
    const chart = echarts.init(el);
    const dark = theme === 'dark';
    const ink = dark ? '#cbd5e1' : '#334155';
    const gridColor = dark ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.08)';
    const top = data.clusters.slice(0, 10);

    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: dark ? '#11192c' : '#ffffff',
        borderColor: dark ? 'rgba(148,163,184,0.22)' : 'rgba(15,23,42,0.12)',
        textStyle: { color: dark ? '#f1f5f9' : '#0f172a', fontSize: 12 },
      },
      grid: { top: 20, right: 26, bottom: 28, left: 132 },
      xAxis: {
        type: 'value',
        axisLabel: { color: ink, fontSize: 11 },
        splitLine: { lineStyle: { color: gridColor } },
      },
      yAxis: {
        type: 'category',
        inverse: true,
        data: top.map((c) => c.cluster_name),
        axisLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: ink, fontSize: 11.5 },
      },
      series: [
        {
          name: '语义簇问数信号量',
          type: 'bar',
          barWidth: 15,
          data: top.map((c) => ({
            value: c.query_count,
            itemStyle: {
              borderRadius: [0, 6, 6, 0],
              color:
                c.status === 'boundary'
                  ? '#fbbf24'
                  : c.status === 'needs_tuning'
                    ? '#fb7185'
                    : new echarts.graphic.LinearGradient(0, 0, 1, 0, [
                        { offset: 0, color: '#0284c7' },
                        { offset: 1, color: '#38bdf8' },
                      ]),
            },
          })),
        },
      ],
    });

    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.dispose();
    };
  }, [data, theme]);

  const handleAction = async (gap: KnowledgeGapItem, action: 'promote_faq' | 'add_eval' | 'generate_yaml') => {
    const key = `${gap.id}-${action}`;
    setActing(key);
    try {
      const res = await api.adminClusterAction({
        gap_id: gap.id > 0 ? gap.id : undefined,
        question: gap.question,
        domain: gap.domain,
        action,
      });
      onToast(res.message, 'ok');
      await load();
      if (action === 'generate_yaml' && res.yaml_draft && onOpenYamlDraft) {
        onOpenYamlDraft(res.yaml_draft);
      }
    } catch (e) {
      onToast((e as Error).message || '执行飞轮动作失败', 'err');
    } finally {
      setActing(null);
    }
  };

  const fw = data?.flywheel;

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">QUESTION CLUSTERING & KNOWLEDGE FLYWHEEL</span>
          <h2>问数语义聚类与知识缺口飞轮</h2>
          <p>自动汇聚高频提问、无关澄清与 👎 反馈信号，按业务意图聚类发现「知识库未覆盖缺口」，支持一键沉淀 FAQ、补充评测用例或自动生成 YAML 指标草稿热部署。</p>
        </div>
        <button type="button" className="adm-btn ghost" onClick={load} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'spin' : ''} /> 刷新飞轮信号
        </button>
      </div>

      {/* Flywheel KPIs */}
      <div className="adm-kpi-grid">
        <div className="adm-kpi">
          <div className="adm-kpi-top">
            <span>累计捕获意图信号</span>
            <Radar size={15} className="tone-accent" />
          </div>
          <div className="adm-kpi-val">
            <strong>{fw?.total_signals ?? '—'}</strong>
            <em>条</em>
          </div>
          <span className="adm-kpi-sub">聚合为 {fw?.cluster_count ?? 0} 个金融语义簇</span>
        </div>

        <div className="adm-kpi">
          <div className="adm-kpi-top">
            <span>语义知识覆盖率</span>
            <TrendingUp size={15} className="tone-pos" />
          </div>
          <div className="adm-kpi-val">
            <strong>{fw ? fw.coverage_rate.toFixed(1) : '—'}</strong>
            <em>%</em>
          </div>
          <span className="adm-kpi-sub">飞轮驱动持续提升指标命中率</span>
        </div>

        <div className="adm-kpi">
          <div className="adm-kpi-top">
            <span>待补齐知识缺口</span>
            <Lightbulb size={15} className="tone-warn" />
          </div>
          <div className="adm-kpi-val">
            <strong>{fw?.open_gaps ?? 0}</strong>
            <em>项</em>
          </div>
          <span className="adm-kpi-sub">支持一键转 YAML 草稿热上线</span>
        </div>

        <div className="adm-kpi">
          <div className="adm-kpi-top">
            <span>飞轮已闭环转化</span>
            <CheckCircle2 size={15} className="tone-pos" />
          </div>
          <div className="adm-kpi-val">
            <strong>{fw?.resolved_gaps ?? 0}</strong>
            <em>项</em>
          </div>
          <span className="adm-kpi-sub">已回流至 FAQ / 评测 / YAML 知识库</span>
        </div>
      </div>

      {/* Knowledge Gap Discovery Queue (The Star Feature!) */}
      <section className="adm-card">
        <div className="adm-card-head">
          <h3>
            <Lightbulb size={15} className="tone-warn" /> 自动发现的知识缺口队列（一键飞轮转化）
          </h3>
          <span className="adm-muted-tag">点击「生成 YAML 指标草稿」将自动跳转热部署编辑器</span>
        </div>

        <div className="adm-gap-grid">
          {(data?.gaps ?? []).map((gap) => (
            <div key={`${gap.id}-${gap.question}`} className={`adm-gap-card ${gap.status}`}>
              <div className="adm-gap-top">
                <div className="adm-gap-badges">
                  <span className="adm-pill accent">{gap.domain}</span>
                  <span className="adm-pill neutral">{gap.cluster_name}</span>
                  <span className={`adm-pill ${gap.status === 'resolved' ? 'pos' : 'warn'}`}>
                    {gap.status === 'resolved' ? `已闭环 · ${gap.resolved_action}` : `高频缺口 · ${gap.signal_count} 次信号`}
                  </span>
                </div>
              </div>
              <strong className="adm-gap-q">{gap.question}</strong>
              <p className="adm-gap-reason">{gap.reason}</p>

              <div className="adm-gap-actions">
                <button
                  type="button"
                  className="adm-mini-btn"
                  disabled={acting === `${gap.id}-promote_faq`}
                  onClick={() => handleAction(gap, 'promote_faq')}
                >
                  <Flame size={12} /> 沉淀为 FAQ
                </button>
                <button
                  type="button"
                  className="adm-mini-btn"
                  disabled={acting === `${gap.id}-add_eval`}
                  onClick={() => handleAction(gap, 'add_eval')}
                >
                  <PlusCircle size={12} /> 加入评测集
                </button>
                <button
                  type="button"
                  className="adm-btn primary sm"
                  disabled={acting === `${gap.id}-generate_yaml`}
                  onClick={() => handleAction(gap, 'generate_yaml')}
                >
                  <FileCode2 size={12} /> 生成 YAML 草稿热部署
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Cluster Distribution Chart + Semantic Cluster Cards */}
      <div className="adm-two-col">
        <section className="adm-card">
          <div className="adm-card-head">
            <h3>
              <Sparkles size={15} /> 高频金融问数语义簇热度分布
            </h3>
            <span className="adm-muted-tag">蓝色=已覆盖 · 琥珀=澄清边界</span>
          </div>
          <div ref={chartRef} className="adm-chart tall" />
        </section>

        <section className="adm-card">
          <div className="adm-card-head">
            <h3>语义簇健康度明细</h3>
            <span className="adm-muted-tag">共 {data?.clusters.length ?? 0} 簇</span>
          </div>
          <div className="adm-cluster-list">
            {(data?.clusters ?? []).map((c) => (
              <div key={c.cluster_key} className="adm-cluster-item">
                <div className="adm-cluster-head">
                  <strong>{c.cluster_name}</strong>
                  <span className={`adm-pill ${c.status === 'boundary' ? 'warn' : c.status === 'needs_tuning' ? 'neg' : 'pos'}`}>
                    {c.query_count} 次 · {c.helpful_rate}% 好评
                  </span>
                </div>
                <div className="adm-cluster-sub">
                  <span className="adm-mini-tag">{c.domain}</span>
                  {c.metric_code && <code>{c.metric_code}</code>}
                  <span>均耗 {c.avg_ms} ms</span>
                </div>
                <div className="adm-cluster-qs">
                  {c.sample_questions.map((sq) => (
                    <span key={sq}>「{sq}」</span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
