import { useEffect, useState } from 'react';

/** Subtle live-updating system telemetry readout for the sci-fi landing hero. */
export function Telemetry() {
  const [latency, setLatency] = useState(12);

  useEffect(() => {
    const id = window.setInterval(() => {
      setLatency(10 + Math.floor(Math.random() * 6));
    }, 2400);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="telemetry" aria-label="引擎遥测状态">
      <div className="tel-card">
        <span className="tel-k">NEURAL ENGINE</span>
        <strong className="tel-v online">
          <i />
          ONLINE
        </strong>
      </div>
      <div className="tel-card">
        <span className="tel-k">LATENCY</span>
        <strong className="tel-v">{latency} ms</strong>
      </div>
      <div className="tel-card">
        <span className="tel-k">SQL COMPILER</span>
        <strong className="tel-v">VERIFIED</strong>
      </div>
      <div className="tel-card">
        <span className="tel-k">FIN METRICS</span>
        <strong className="tel-v">35 READY</strong>
      </div>
    </div>
  );
}

const ITEMS = [
  'FINANCE SEMANTIC LAYER · 35 CORE METRICS',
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
