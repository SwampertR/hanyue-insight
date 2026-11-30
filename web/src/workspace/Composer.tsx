import { AnimatePresence, motion } from 'framer-motion';
import { ArrowUp, Command, Database, Eraser, Loader2, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Domain, Mode } from '../types';

interface SlashItem {
  cmd: string;
  label: string;
  prompt: string;
  action?: 'clear';
}

const SLASH_ITEMS: SlashItem[] = [
  { cmd: '/逾期率', label: '当前金额逾期率与资产质量', prompt: '当前金额逾期率是多少' },
  { cmd: '/年利率', label: '当前在贷加权平均年利率', prompt: '当前在贷加权平均年利率是多少' },
  { cmd: '/理财规模', label: '当前理财持仓规模（AUM）', prompt: '当前理财持仓规模是多少' },
  { cmd: '/交易趋势', label: '最近三个月交易金额变化情况', prompt: '最近三个月交易金额变化情况' },
  { cmd: '/放款金额', label: '本月放款金额统计', prompt: '本月放款金额是多少' },
  { cmd: '/催收回收', label: '当前催收回收率表现', prompt: '催收回收率是多少' },
  { cmd: '/清空', label: '开启全新空白问数会话', prompt: '', action: 'clear' },
];

interface Props {
  value: string;
  onChange: (v: string) => void;
  onSend: (q?: string) => void;
  onClearSession: () => void;
  busy: boolean;
  mode: Mode;
  domain: Domain;
  onDomain: (d: Domain) => void;
}

export function Composer({ value, onChange, onSend, onClearSession, busy, mode, domain, onDomain }: Props) {
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const [slashOpen, setSlashOpen] = useState(false);

  // Auto-grow textarea up to 160px
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(160, Math.max(26, el.scrollHeight)) + 'px';
  }, [value]);

  const trimmed = value.trim();
  const filterText = trimmed.startsWith('/') ? trimmed.slice(1).toLowerCase() : '';
  const visibleCommands = SLASH_ITEMS.filter(
    (item) => !filterText || item.cmd.toLowerCase().includes(filterText) || item.label.toLowerCase().includes(filterText),
  );
  const showPopover = slashOpen || (trimmed.startsWith('/') && trimmed.length <= 12);

  const cycleDomain = () => {
    if (mode === 'demo') return;
    onDomain(domain === 'live' ? 'demo' : 'live');
  };

  const domainLabel = mode === 'demo' || domain === 'demo' ? '金融演示库' : '生产库 · MySQL';

  const pickCommand = (item: SlashItem) => {
    setSlashOpen(false);
    if (item.action === 'clear') {
      onChange('');
      onClearSession();
      return;
    }
    onChange('');
    onSend(item.prompt);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      setSlashOpen(false);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (showPopover && trimmed.startsWith('/') && visibleCommands.length === 1) {
        pickCommand(visibleCommands[0]);
        return;
      }
      setSlashOpen(false);
      if (trimmed && !busy) onSend();
    }
  };

  return (
    <div className="composer-dock">
      <div className="composer-wrap">
        <AnimatePresence>
          {showPopover && visibleCommands.length > 0 && (
            <motion.div
              className="slash-popover"
              initial={{ opacity: 0, y: 8, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 6, scale: 0.98 }}
              transition={{ duration: 0.16 }}
              role="listbox"
              aria-label="快捷分析指令"
            >
              <div className="slash-head">
                <Sparkles size={12} /> 快捷金融指令 · 点击或回车执行
              </div>
              {visibleCommands.map((item) => (
                <button key={item.cmd} type="button" className="slash-item" onClick={() => pickCommand(item)}>
                  <code>{item.cmd}</code>
                  <span>{item.label}</span>
                </button>
              ))}
            </motion.div>
          )}
        </AnimatePresence>

        <div className={`composer-box ${busy ? 'is-busy' : ''}`}>
          <textarea
            ref={areaRef}
            rows={1}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="输入金融业务问题，例如：当前金额逾期率是多少、最近三个月交易金额变化情况…（输入 / 唤起快捷指令）"
            disabled={busy}
            aria-label="输入金融数据分析问题"
          />

          <div className="composer-bar">
            <div className="composer-tools">
              <button
                type="button"
                className="tool-chip"
                onClick={cycleDomain}
                title={mode === 'demo' ? '当前为金融演示样本库' : '点击切换生产库 / 金融演示库'}
              >
                <Database size={13} />
                <span>{domainLabel}</span>
              </button>
              <button
                type="button"
                className={`tool-chip ${showPopover ? 'on' : ''}`}
                onClick={() => setSlashOpen((v) => !v)}
                title="快捷分析指令"
              >
                <Command size={13} />
                <span>指令 /</span>
              </button>
              {value.length > 0 && (
                <button type="button" className="tool-chip subtle" onClick={() => onChange('')} title="清空输入">
                  <Eraser size={13} />
                  <span>清空</span>
                </button>
              )}
            </div>

            <motion.button
              type="button"
              className={`send-btn ${trimmed && !busy ? 'ready' : ''}`}
              disabled={!trimmed || busy}
              whileTap={{ scale: 0.94 }}
              onClick={() => {
                setSlashOpen(false);
                onSend();
              }}
              aria-label="发送问题"
            >
              {busy ? <Loader2 size={16} className="spin" /> : <ArrowUp size={17} strokeWidth={2.4} />}
            </motion.button>
          </div>
        </div>
        <p className="composer-hint">语义层编译只读 SQL · 全程可追溯审计 · Enter 发送 · Shift + Enter 换行</p>
      </div>
    </div>
  );
}
