import { type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Sparkline, type SparklineTone } from '../ui/Sparkline';
import { useDocumentVisible, useReducedMotionSafe } from '../ui/motion';

function nextBounded(arr: number[], delta: number, min: number, max: number): number[] {
  const last = arr[arr.length - 1] ?? (min + max) / 2;
  const val = Math.max(min, Math.min(max, Math.round((last + delta) * 10) / 10));
  return [...arr.slice(1), val];
}

interface TelemetryPodProps {
  label: string;
  value: ReactNode;
  online?: boolean;
  series: number[];
  tone: SparklineTone;
  reducedMotion: boolean;
}

/** 带 3D 透视微倾（<= 6deg）与鼠标光学边缘反射的遥测舱卡片 */
function TelemetryPod({ label, value, online = false, series, tone, reducedMotion }: TelemetryPodProps) {
  const cardRef = useRef<HTMLDivElement>(null);

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = cardRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    el.style.setProperty('--mx', `${x.toFixed(1)}px`);
    el.style.setProperty('--my', `${y.toFixed(1)}px`);

    if (!reducedMotion && rect.width > 0 && rect.height > 0) {
      const nx = x / rect.width - 0.5;
      const ny = y / rect.height - 0.5;
      const rx = Math.max(-5.5, Math.min(5.5, -ny * 10));
      const ry = Math.max(-5.5, Math.min(5.5, nx * 10));
      el.style.transform = `perspective(800px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg) translateY(-1px)`;
    }
  };

  const handlePointerLeave = () => {
    const el = cardRef.current;
    if (!el) return;
    el.style.transform = 'perspective(800px) rotateX(0deg) rotateY(0deg) translateY(0px)';
  };

  return (
    <div
      ref={cardRef}
      className="tel-card"
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
    >
      <div className="tel-head">
        <span className="tel-k">{label}</span>
        <strong className={online ? 'tel-v online' : 'tel-v'}>{value}</strong>
      </div>
      <div className="tel-spark">
        <Sparkline values={series} tone={tone} width={112} height={22} area animate />
      </div>
    </div>
  );
}

/**
 * 活的金融引擎实时遥测舱：每 1.2s 推入新数据点，标签页隐藏或减动效时自动暂停。
 */
export function Telemetry() {
  const visible = useDocumentVisible();
  const reducedMotion = useReducedMotionSafe();

  const [latency, setLatency] = useState(11.4);
  const [engineSeries, setEngineSeries] = useState<number[]>([92, 94, 93, 95, 96, 95, 97, 96, 98, 97, 98, 99]);
  const [latencySeries, setLatencySeries] = useState<number[]>([12.8, 12.2, 11.9, 12.4, 11.6, 11.2, 11.8, 11.5, 11.1, 11.7, 11.3, 11.4]);
  const [compilerSeries, setCompilerSeries] = useState<number[]>([98.2, 98.5, 98.4, 98.9, 99.1, 99.0, 99.3, 99.2, 99.4, 99.3, 99.5, 99.6]);
  const [metricSeries, setMetricSeries] = useState<number[]>([31, 32, 32, 33, 34, 34, 35, 35, 35, 35, 35, 35]);

  useEffect(() => {
    if (!visible || reducedMotion) return;
    const id = window.setInterval(() => {
      const nextLatency = Math.round((9.8 + Math.random() * 4.4) * 10) / 10;
      setLatency(nextLatency);
      setLatencySeries((prev) => [...prev.slice(1), nextLatency]);
      setEngineSeries((prev) => nextBounded(prev, (Math.random() - 0.45) * 2.6, 91, 99.6));
      setCompilerSeries((prev) => nextBounded(prev, (Math.random() - 0.42) * 0.6, 98.0, 99.9));
      setMetricSeries((prev) => nextBounded(prev, (Math.random() - 0.48) * 1.2, 33, 35));
    }, 1200);
    return () => window.clearInterval(id);
  }, [visible, reducedMotion]);

  return (
    <div className="telemetry" aria-label="引擎遥测状态">
      <TelemetryPod
        label="NEURAL ENGINE"
        online
        value={
          <>
            <i />
            ONLINE
          </>
        }
        series={engineSeries}
        tone="cyan"
        reducedMotion={reducedMotion}
      />
      <TelemetryPod
        label="LATENCY"
        value={`${latency.toFixed(1)} ms`}
        series={latencySeries}
        tone="cyan"
        reducedMotion={reducedMotion}
      />
      <TelemetryPod
        label="SQL COMPILER"
        value="VERIFIED"
        series={compilerSeries}
        tone="gold"
        reducedMotion={reducedMotion}
      />
      <TelemetryPod
        label="FIN METRICS"
        value="38 READY"
        series={metricSeries}
        tone="pos"
        reducedMotion={reducedMotion}
      />
    </div>
  );
}

const ITEMS = [
  'FINANCE SEMANTIC LAYER · 38 CORE METRICS',
  'LINEAGE TRACE · 100% SQL AUDITABLE',
  'CREDIT · WEALTH · TRANSACTION · RISK · COLLECTION',
  'MYSQL PRODUCTION · READ-ONLY COMPILER',
  'ENCRYPTION · SCRYPT + TLS 1.3',
];

export function Ticker() {
  return (
    <footer className="auth-ticker" aria-hidden="true">
      <div className="ticker-track">
        {[...ITEMS, ...ITEMS].map((item, i) => (
          <span key={i} className="ticker-item">
            <i />
            {item}
          </span>
        ))}
      </div>
    </footer>
  );
}
