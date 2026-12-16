export function Calendar() {
  return (
    <svg viewBox="0 0 136 124" fill="none">
      <defs>
        <linearGradient id="calendar-top" x2=".85" y2="1">
          <stop stopColor="#69dcff"/><stop offset="1" stopColor="#269cef"/>
        </linearGradient>
        <linearGradient id="clock-rim" x2=".6" y2="1">
          <stop stopColor="#92a8ff"/><stop offset="1" stopColor="#5a72df"/>
        </linearGradient>
      </defs>
      <ellipse cx="68" cy="110" rx="48" ry="5" fill="#c8eaff"/>
      <g transform="rotate(-9 60 64)">
        <rect x="15" y="26" width="88" height="77" rx="11" fill="#289acc"/>
        <rect x="18" y="22" width="88" height="77" rx="11" fill="#87d5ff"/>
        <rect x="18" y="19" width="88" height="77" rx="11" fill="#fff"/>
        <path d="M18 42V30q0-11 11-11h66q11 0 11 11v12Z" fill="url(#calendar-top)"/>
        <path d="M38 15v14m48-14v14" stroke="#2684c2" strokeWidth="9" strokeLinecap="round"/>
        <path d="M39 13v14m48-14v14" stroke="#bfefff" strokeWidth="7" strokeLinecap="round"/>
        <path d="M32 56h8m28 0h8m10 0h8M50 69h8m10 0h8M32 82h8m10 0h8" stroke="#c0e6ff" strokeWidth="6" strokeLinecap="round"/>
        <path d="M50 56h8M32 69h8" stroke="#3abafa" strokeWidth="6" strokeLinecap="round"/>
      </g>
      <circle cx="97" cy="83" r="25" fill="url(#clock-rim)"/>
      <circle cx="98" cy="82" r="19" fill="#f8fbff"/>
      <path d="M98 70v12l8 5" stroke="#566dce" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round"/>
      <circle cx="98" cy="82" r="3" fill="#ffb44b"/>
      <path d="m116 26 2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="#77d1f8"/>
    </svg>
  );
}

export function Announcements() {
  return (
    <svg viewBox="0 0 136 124" fill="none">
      <defs>
        <linearGradient id="horn" x2=".45" y2="1">
          <stop stopColor="#95caff"/><stop offset=".46" stopColor="#669ffa"/><stop offset="1" stopColor="#3274ea"/>
        </linearGradient>
        <linearGradient id="rim" x2=".3" y2="1">
          <stop stopColor="white"/><stop offset="1" stopColor="#b1d6ff"/>
        </linearGradient>
      </defs>
      <ellipse cx="69" cy="110" rx="43" ry="5" fill="#d9e8ff"/>
      <g transform="rotate(-16 67 65)">
        <path d="M29 71h17l7 30q1 6-5 6h-6q-5 0-6-5Z" fill="#3568cf"/>
        <path d="M29 73h9l8 34h-5q-4 0-5-5Z" fill="url(#horn)"/>
        <rect x="9" y="49" width="25" height="25" rx="11" fill="#a5caff"/>
        <path d="M38 44c19 0 40-10 58-21v77C75 87 57 78 38 78Z" fill="url(#horn)"/>
        <path d="M43 51q23 0 47-15M44 57q22 0 41-9" stroke="#bcdcff" strokeWidth="3" strokeLinecap="round" opacity=".65"/>
        <rect x="19" y="44" width="24" height="34" rx="8" fill="url(#rim)"/>
        <path d="M27 53v15m6-15v15" stroke="#8cbbff" strokeWidth="3" strokeLinecap="round"/>
        <ellipse cx="95" cy="61.5" rx="18" ry="40.5" fill="url(#rim)"/>
        <ellipse cx="97" cy="61.5" rx="12.5" ry="33.5" fill="#4167cc"/>
        <path d="M86 48h5c10 0 10 27 0 27h-5q-3-14 0-27Z" fill="#b7d9ff"/>
      </g>
      <path d="m114 30 7-8m-3 20 11-3m-9 15 8 3" stroke="#659bfa" strokeWidth="3.5" strokeLinecap="round"/>
      <path d="m35 23 2 6 6 2-6 2-2 6-2-6-6-2 6-2Z" fill="#b2cffc"/>
    </svg>
  );
}

export function Books() {
  return (
    <svg viewBox="0 0 136 124" fill="none" strokeLinejoin="round">
      <defs>
        <linearGradient id="green" x2=".75" y2="1">
          <stop stopColor="#8aeee1"/><stop offset="1" stopColor="#32c4ac"/>
        </linearGradient>
        <linearGradient id="pages">
          <stop stopColor="#addfdc"/><stop offset="1" stopColor="white"/>
        </linearGradient>
      </defs>
      <ellipse cx="66" cy="109" rx="48" ry="6" fill="#c5eee6"/>
      <path d="m12 83 50-19 58 18-53 24Z" fill="#098e81" stroke="#098e81" strokeWidth="5"/>
      <path d="m64 87 53-21q-4 9 0 16l-52 22Z" fill="url(#pages)"/>
      <path d="m12 67 51-19 57 18-55 23Z" fill="#52c9bb" stroke="#52c9bb" strokeWidth="4"/>
      <path d="M65 87q-6 7 1 21L14 90c-11-4-9-25 1-24Z" fill="#12ab98"/>
      <path d="m23 71-1 17m8-15-1 17" stroke="#bdf5ea" strokeWidth="3"/>
      <path d="m23 67 49-18 48 17-47 21Z" fill="#42ae9d" stroke="#42ae9d" strokeWidth="4"/>
      <path d="m25 51 50 16v18L24 67q4-8 1-16Z" fill="#f8fffd"/>
      <path d="M74 67v20l43-17q10-7 1-20Z" fill="#98ded1"/>
      <path d="m21 50 51-18 45 18-43 19Z" fill="#c3f0e9" stroke="#c3f0e9" strokeWidth="4"/>
      <path d="M43 62v17l5-2 6 6V66Z" fill="#ffae52"/>
      <path d="m14 49 46-19 49 15-48 23Z" fill="#13a08d" stroke="#13a08d" strokeWidth="4"/>
      <path d="m58 50 48-20q-4 7 0 16L58 66Z" fill="url(#pages)"/>
      <path d="M60 48q-6 11 1 21L15 53C4 49 8 28 17 32Z" fill="#20b69e"/>
      <path d="m15 33 46-19 48 15-49 21Z" fill="url(#green)" stroke="url(#green)" strokeWidth="4"/>
      <path d="m33 39 45-19" stroke="#adeee1" strokeWidth="3"/>
      <path d="m52 34 18-8 18 6-18 8Z" fill="white" opacity=".84"/>
      <path d="m105 8 2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="#81dbce"/>
    </svg>
  );
}

export function Clipboard() {
  return (
    <svg viewBox="0 0 136 124" fill="none">
      <defs>
        <linearGradient id="board" x2=".7" y2="1">
          <stop stopColor="#ffcf78"/><stop offset="1" stopColor="#ff9c37"/>
        </linearGradient>
      </defs>
      <ellipse cx="65" cy="111" rx="44" ry="5" fill="#ffe5c1"/>
      <g transform="rotate(12 68 62)">
        <rect x="31" y="20" width="68" height="87" rx="10" fill="#f08c32"/>
        <rect x="34" y="18" width="68" height="87" rx="10" fill="url(#board)"/>
        <rect x="41" y="26" width="54" height="71" rx="5" fill="#fffdf6"/>
        <path d="M52 25q0-4 4-4h5a7 7 0 0 1 14 0h5q4 0 4 4v6q0 3-4 3H56q-4 0-4-3Z" fill="#ea8223"/>
        <path d="M52 23q0-4 4-4h5a7 7 0 0 1 14 0h5q4 0 4 4v5q0 3-4 3H56q-4 0-4-3Z" fill="#ffb246"/>
        <circle cx="68" cy="19" r="3" fill="#fff6db"/>
        <g strokeLinecap="round" strokeWidth="3.5" strokeLinejoin="round">
          <path d="m49 46 3 3 6-7m-9 20 3 3 6-7m-9 20 3 3 6-7" stroke="#ff9e37"/>
          <path d="M66 46h20M66 62h20M66 78h10" stroke="#f6d8a9"/>
        </g>
      </g>
      <g transform="rotate(37 102 76)">
        <rect x="96" y="43" width="13" height="57" rx="5" fill="#517fc8"/>
        <path d="M96 53h7v45h-7Z" fill="#8abbff"/>
        <path d="M96 98h13l-6.5 13Z" fill="#ffd0a4"/>
        <path d="m100 106 2.5 5 2.5-5Z" fill="#35528c"/>
        <path d="M96 54h13" stroke="#fff" strokeWidth="4"/>
      </g>
      <path d="m18 36 2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="#ffca70"/>
    </svg>
  );
}

export function AccessCard() {
  return (
    <svg viewBox="0 0 136 124" fill="none">
      <defs>
        <linearGradient id="pass" x2=".8" y2="1">
          <stop stopColor="#ff9fb6"/><stop offset="1" stopColor="#e5507b"/>
        </linearGradient>
      </defs>
      <ellipse cx="70" cy="111" rx="46" ry="5" fill="#ffd5e0"/>
      <g transform="rotate(12 77 62)">
        <rect x="46" y="23" width="65" height="83" rx="11" fill="#cc416a"/>
        <rect x="49" y="20" width="65" height="83" rx="11" fill="url(#pass)"/>
        <rect x="69" y="29" width="25" height="7" rx="3.5" fill="#b73f69"/>
        <path d="M76 31 69 6m18 25L94 6" stroke="#ffb95a" strokeWidth="7" strokeLinecap="round"/>
        <rect x="72" y="22" width="19" height="11" rx="4" fill="#ffdc8b"/>
        <path d="M86 57q6 6 0 12m6-17q11 11 0 22m6-27q16 16 0 32" stroke="#fff" strokeWidth="3.5" strokeLinecap="round"/>
      </g>
      <g transform="rotate(-13 44 81)">
        <rect x="14" y="60" width="62" height="43" rx="8" fill="#eca1b6"/>
        <rect x="14" y="57" width="62" height="43" rx="8" fill="#fffafd"/>
        <circle cx="33" cy="74" r="6" fill="#fa85a2"/>
        <path d="M23 90a10 8 0 0 1 20 0Z" fill="#fa85a2"/>
        <path d="M51 73h15m-15 9h10" stroke="#f4bed2" strokeWidth="4" strokeLinecap="round"/>
      </g>
      <path d="m26 22 2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="#ff9eb9"/>
    </svg>
  );
}

export function Graduation() {
  return (
    <svg viewBox="0 0 136 124" fill="none">
      <defs>
        <linearGradient id="cap" x2=".7" y2="1">
          <stop stopColor="#c2b2ff"/><stop offset="1" stopColor="#8464ec"/>
        </linearGradient>
        <linearGradient id="degree" x2="0" y2="1">
          <stop stopColor="#fff"/><stop offset="1" stopColor="#dad5ff"/>
        </linearGradient>
      </defs>
      <ellipse cx="67" cy="110" rx="49" ry="5" fill="#e1dbff"/>
      <path d="M29 44h75v27c-14 19-57 19-75 0Z" fill="url(#cap)"/>
      <path d="m29 58 37 15 38-15V44H29Z" fill="#6748c6"/>
      <path d="m11 45 55-20 56 20v5L66 71 11 50Z" stroke="#7050d5" fill="#7050d5" strokeWidth="4" strokeLinejoin="round"/>
      <path d="m11 44 55-23 56 23-56 22Z" stroke="url(#cap)" fill="url(#cap)" strokeWidth="5" strokeLinejoin="round"/>
      <path d="m66 44 42 6q7 1 7 8v16" stroke="#ffcb67" strokeWidth="3.5" strokeLinecap="round"/>
      <ellipse cx="66" cy="43" rx="7" ry="4" fill="#7354d7"/>
      <circle cx="115" cy="71" r="4" fill="#ffa540"/>
      <path d="M110 88q-1-14 5-14t5 14q-5 4-10 0" fill="#ffbe55"/>
      <g transform="rotate(-14 62 92)">
        <rect x="23" y="82" width="80" height="21" rx="10.5" fill="url(#degree)" stroke="#ccc2fa"/>
        <ellipse cx="95" cy="92" rx="7" ry="10" fill="#fdfcff" stroke="#c2b2f7" strokeWidth="2"/>
        <ellipse cx="95" cy="92" rx="3.5" ry="6" fill="#e0daff"/>
        <path d="M57 82q-6 10 0 21h11q-7-11 0-21Z" fill="#9371ec"/>
        <path d="m58 95-7 15 7-2 4 6 4-15Z" fill="#7954d8"/>
      </g>
      <path d="m31 13 2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="#b3a0ff"/>
    </svg>
  );
}
