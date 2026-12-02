import { motion } from 'framer-motion';
import { Check, ShieldCheck } from 'lucide-react';
import { OB_EASE, useReducedMotionSafe } from '../ui/motion';

interface Props {
  step: number;
  granted: boolean;
  demo: boolean;
}

const STEPS_LIVE = ['校验凭证与会话签名', '同步机构数据权限与金融口径', '建立 MySQL 加密只读通道'];
const STEPS_DEMO = ['初始化金融业务演示数据舱', '载入信贷 / 理财 / 交易语义层', '预热交互式可视化工作台'];

export function VerifyOverlay({ step, granted, demo }: Props) {
  const steps = demo ? STEPS_DEMO : STEPS_LIVE;
  const reducedMotion = useReducedMotionSafe();

  return (
    <motion.div
      className="verify-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reducedMotion ? 0.16 : 0.3 }}
      role="status"
      aria-live="assertive"
    >
      <motion.div
        className={`verify-core ${granted ? 'is-granted' : ''}`}
        initial={reducedMotion ? { opacity: 0 } : { scale: 0.92, opacity: 0 }}
        animate={
          granted
            ? reducedMotion
              ? { opacity: 1 }
              : { scale: [1, 0.98, 1.05], opacity: [1, 1, 0.92] }
            : { scale: 1, opacity: 1 }
        }
        exit={reducedMotion ? { opacity: 0 } : { scale: 1.08, opacity: 0 }}
        transition={
          granted && !reducedMotion
            ? { duration: 0.72, times: [0, 0.4, 1], ease: OB_EASE }
            : { duration: reducedMotion ? 0.16 : 0.42, ease: OB_EASE }
        }
      >
        <div className="verify-rings" aria-hidden="true">
          {/* 光环向中心坍缩凝聚（0 -> 300ms） */}
          <motion.div
            className="verify-rings-collapse"
            animate={
              granted
                ? reducedMotion
                  ? { scale: 0.92, opacity: 0.85 }
                  : { scale: 0.2, opacity: 0.12 }
                : { scale: 1, opacity: 1 }
            }
            transition={{ duration: reducedMotion ? 0.12 : 0.3, ease: OB_EASE }}
          >
            <svg viewBox="0 0 180 180" className="ring-svg">
              <circle cx="90" cy="90" r="78" className="ring-outer" />
              <circle cx="90" cy="90" r="62" className="ring-mid" />
              <circle cx="90" cy="90" r="46" className="ring-inner" />
            </svg>
          </motion.div>

          {/* 中心绽放星门光晕脉冲（300ms -> 750ms, scale: 0 -> 3） */}
          {granted && !reducedMotion && (
            <>
              <motion.div
                className="verify-stargate-burst"
                initial={{ scale: 0, opacity: 0.9 }}
                animate={{ scale: 3, opacity: 0 }}
                transition={{ delay: 0.28, duration: 0.45, ease: OB_EASE }}
              />
              <motion.div
                className="verify-stargate-ring"
                initial={{ scale: 0.16, opacity: 0.92 }}
                animate={{ scale: 2.8, opacity: 0 }}
                transition={{ delay: 0.26, duration: 0.48, ease: OB_EASE }}
              />
            </>
          )}

          <motion.div
            className="verify-center"
            animate={granted && !reducedMotion ? { scale: [1, 1.16, 1] } : { scale: 1 }}
            transition={{ duration: 0.32, ease: OB_EASE }}
          >
            {granted ? <Check size={28} strokeWidth={2.4} /> : <ShieldCheck size={26} strokeWidth={1.8} />}
          </motion.div>
        </div>

        <div className="verify-meta">
          <span className="verify-code">
            {granted ? 'ACCESS GRANTED · JUMPING' : demo ? 'FINANCE SANDBOX · INITIALIZING' : 'IDENTITY CHECK · IN PROGRESS'}
          </span>
          <h3>{granted ? '已就绪，正在进入金融问数工作台' : demo ? '正在启动金融演示工作台' : '正在核验身份与机构权限'}</h3>
        </div>

        <ul className="verify-steps">
          {steps.map((label, idx) => {
            const done = granted || step > idx;
            const active = !granted && step === idx;
            return (
              <li key={label} className={done ? 'done' : active ? 'active' : ''}>
                <span className="step-dot">{done ? <Check size={11} strokeWidth={3} /> : <i />}</span>
                <span>{label}</span>
              </li>
            );
          })}
        </ul>
      </motion.div>
    </motion.div>
  );
}
