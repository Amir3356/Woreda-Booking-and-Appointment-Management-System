/** Crisp inline SVG of the Ethiopian flag (Green, Yellow, Red with the blue emblem). */
export default function EthiopianFlag({ className = "w-4 h-3 shrink-0" }) {
  return (
    <svg
      viewBox="0 0 36 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect width="36" height="8" y="0" fill="#078930" />
      <rect width="36" height="8" y="8" fill="#FCDD09" />
      <rect width="36" height="8" y="16" fill="#DA121A" />
      <circle cx="18" cy="12" r="5" fill="#0F47AF" />
      <path
        d="M18 8.3L19 11.1H21.9L19.5 12.8L20.4 15.6L18 13.9L15.6 15.6L16.5 12.8L14.1 11.1H17L18 8.3Z"
        stroke="#FCDD09"
        strokeWidth="0.8"
        fill="none"
      />
    </svg>
  );
}
