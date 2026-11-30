'use client';

import React, { useId } from 'react';

interface SparklineSvgProps {
  values: number[];
  positive?: boolean;
  height?: number;
  className?: string;
}

export function SparklineSvg({
  values,
  positive = true,
  height = 38,
  className = 'w-full',
}: SparklineSvgProps) {
  const gradId = useId();
  const strokeColor = positive ? '#10b981' : '#f43f5e';
  const fillStart = positive ? 'rgba(16, 185, 129, 0.45)' : 'rgba(244, 63, 94, 0.4)';

  if (!values || values.length < 2) {
    return (
      <svg viewBox={`0 0 120 ${height}`} className={className} style={{ height }}>
        <line
          x1="2"
          y1={height - 6}
          x2="118"
          y2={height - 6}
          stroke={strokeColor}
          strokeOpacity="0.35"
          strokeWidth="1.5"
          strokeDasharray="3 3"
        />
      </svg>
    );
  }

  const width = 120;
  const padY = 4;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;

  const pts = values.map((v, idx) => {
    const x = (idx / (values.length - 1)) * width;
    const y = height - padY - ((v - min) / span) * (height - padY * 2);
    return { x, y };
  });

  const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L ${width} ${height} L 0 ${height} Z`;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className={className} style={{ height }} preserveAspectRatio="none">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={fillStart} />
          <stop offset="100%" stopColor="rgba(3, 8, 11, 0)" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path
        d={linePath}
        fill="none"
        stroke={strokeColor}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
