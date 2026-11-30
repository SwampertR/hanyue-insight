interface Props {
  size?: number;
  animated?: boolean;
  className?: string;
}

/** Precision optical prism + rising signal mark for 越界问数. */
export function BrandMark({ size = 28, animated = false, className = '' }: Props) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      aria-hidden="true"
      className={`brand-mark ${animated ? 'is-animated' : ''} ${className}`}
    >
      <defs>
        <linearGradient id="zg-ring" x1="4" y1="4" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="55%" stopColor="#818CF8" />
          <stop offset="100%" stopColor="#BAE6FD" />
        </linearGradient>
        <linearGradient id="zg-bg" x1="0" y1="0" x2="36" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0D172E" />
          <stop offset="100%" stopColor="#060B18" />
        </linearGradient>
      </defs>
      <rect x="1.5" y="1.5" width="33" height="33" rx="10" fill="url(#zg-bg)" stroke="url(#zg-ring)" strokeOpacity="0.45" strokeWidth="1.2" />
      <circle cx="18" cy="18" r="10.5" stroke="url(#zg-ring)" strokeOpacity="0.28" strokeWidth="1" strokeDasharray="2.5 3" className="bm-orbit" />
      <circle cx="18" cy="18" r="7.5" stroke="#38BDF8" strokeOpacity="0.18" strokeWidth="0.8" />
      <path
        d="M11 22.5L15.2 17.3L18.6 19.8L24.8 12.6"
        stroke="url(#zg-ring)"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="24.8" cy="12.6" r="2.2" fill="#E0F2FE" />
      <circle cx="15.2" cy="17.3" r="1.4" fill="#38BDF8" />
    </svg>
  );
}
