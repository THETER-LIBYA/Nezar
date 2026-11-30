'use client';

import React from 'react';

export function BullBackdropSvg() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      {/* Top Emerald/Cyan Aurora Wave */}
      <div
        className="absolute -top-24 left-1/2 -translate-x-1/2 h-[340px] w-[140%] opacity-60 blur-3xl"
        style={{
          background:
            'radial-gradient(ellipse at 50% 45%, rgba(16, 185, 129, 0.36) 0%, rgba(6, 182, 212, 0.2) 38%, rgba(3, 8, 11, 0) 75%)',
        }}
      />

      {/* Glowing Plasma Flow Ribbon behind Hero */}
      <svg
        viewBox="0 0 430 260"
        fill="none"
        className="absolute top-12 left-0 w-full h-64 opacity-45"
        preserveAspectRatio="none"
      >
        <defs>
          <linearGradient id="auroraRibbon" x1="0%" y1="50%" x2="100%" y2="50%">
            <stop offset="0%" stopColor="#10b981" stopOpacity="0.05" />
            <stop offset="45%" stopColor="#34d399" stopOpacity="0.65" />
            <stop offset="75%" stopColor="#06b6d4" stopOpacity="0.55" />
            <stop offset="100%" stopColor="#10b981" stopOpacity="0.05" />
          </linearGradient>
        </defs>
        <path
          d="M-20 135 C 90 65, 175 190, 290 95 C 345 50, 400 75, 450 55"
          stroke="url(#auroraRibbon)"
          strokeWidth="3"
        />
        <path
          d="M-20 155 C 110 95, 195 215, 310 115 C 365 70, 415 95, 455 80"
          stroke="url(#auroraRibbon)"
          strokeWidth="1.5"
          opacity="0.7"
        />
      </svg>

      {/* Subtle Candlestick Lattice + Geometric Bull Silhouette on Right (matching reference aesthetic) */}
      <svg
        viewBox="0 0 220 180"
        fill="none"
        className="absolute top-14 -right-4 w-56 h-44 opacity-30"
      >
        {/* Background Candlesticks */}
        <g stroke="#10b981" strokeWidth="1.5" opacity="0.5">
          <line x1="25" y1="45" x2="25" y2="115" />
          <rect x="21" y="65" width="8" height="30" fill="#10b981" fillOpacity="0.35" />
          <line x1="48" y1="30" x2="48" y2="105" />
          <rect x="44" y="48" width="8" height="36" fill="#06b6d4" fillOpacity="0.35" />
          <line x1="71" y1="50" x2="71" y2="120" />
          <rect x="67" y="62" width="8" height="28" fill="#10b981" fillOpacity="0.35" />
          <line x1="172" y1="22" x2="172" y2="95" />
          <rect x="168" y="38" width="8" height="34" fill="#10b981" fillOpacity="0.4" />
          <line x1="194" y1="15" x2="194" y2="85" />
          <rect x="190" y="28" width="8" height="38" fill="#34d399" fillOpacity="0.4" />
        </g>

        {/* Geometric Cybernetic Bull Head Crest */}
        <path
          d="M95 58 L72 34 L82 65 L68 92 L92 126 L124 140 L152 124 L166 90 L150 62 L162 32 L136 56 Z"
          fill="#06221e"
          stroke="#10b981"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path
          d="M104 86 L112 88 L108 94 Z M142 86 L134 88 L138 94 Z"
          fill="#34d399"
        />
        <path
          d="M104 114 L124 128 L142 114"
          stroke="#06b6d4"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>

      {/* Bottom Subtle Emerald Glow under Tab Bar */}
      <div
        className="absolute -bottom-16 left-1/2 -translate-x-1/2 h-40 w-[90%] opacity-40 blur-3xl"
        style={{
          background: 'radial-gradient(circle, rgba(16,185,129,0.45) 0%, rgba(3,8,11,0) 70%)',
        }}
      />
    </div>
  );
}
