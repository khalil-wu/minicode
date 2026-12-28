import { useI18n } from "../i18n";

export function RollingNumber({
  value,
  prefix = "",
  className = "",
  variant = "diff-stat",
}: {
  value: number;
  prefix?: string;
  className?: string;
  variant?: "diff-stat" | "inline";
}) {
  const { locale } = useI18n();
  const formatted = value.toLocaleString(locale);
  const characters = Array.from(formatted);
  let place = characters.filter(isDigit).length;

  return (
    <span
      className={["rolling-number", className].filter(Boolean).join(" ")}
      aria-label={`${prefix}${formatted}`}
    >
      {prefix && <span className="rolling-number-separator" aria-hidden="true">{prefix}</span>}
      {characters.map((character, index) => isDigit(character) ? (
        <span key={`digit-${--place}`} className="rolling-number-column" data-variant={variant} aria-hidden="true">
          <span className="rolling-number-window">
            <span className="rolling-number-stack" style={{ transform: `translateY(-${character}lh)` }}>{"0\n1\n2\n3\n4\n5\n6\n7\n8\n9"}</span>
          </span>
        </span>
      ) : <span key={`separator-${index}`} className="rolling-number-separator" aria-hidden="true">{character}</span>)}
    </span>
  );
}

function isDigit(character: string) { return character >= "0" && character <= "9"; }
