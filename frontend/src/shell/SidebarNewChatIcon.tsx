import { useEffect, useRef, useState } from "react";
import { SourceNavigationNewChat } from "../components/SourceNavigationButton";
import { useAppStore } from "../stores";

// xDDm, 40 frames at 60 fps. Positions include the parent translation.
const duration = "0.666666667s";
const positions = [
  "6.797 13.176; 6.792 13.167; 6.774 13.139; 6.747 13.091; 6.712 13.023",
  "6.672 12.933; 6.63 12.822; 6.591 12.685; 6.563 12.527; 6.554 12.35",
  "6.576 12.157; 6.637 11.958; 6.742 11.764; 6.89 11.586; 7.07 11.432",
  "7.33 11.282; 7.619 11.207; 7.913 11.218; 8.195 11.311; 8.446 11.473",
  "8.656 11.687; 8.817 11.94; 8.921 12.224; 8.956 12.522; 8.913 12.817",
  "8.792 13.088; 8.603 13.319; 8.446 13.426; 8.251 13.524; 8.04 13.591",
  "7.825 13.617; 7.62 13.606; 7.432 13.563; 7.266 13.501; 7.126 13.429",
  "7.01 13.355; 6.922 13.289; 6.857 13.234; 6.815 13.194; 6.797 13.176",
  "6.797 13.176",
].join("; ");

let colorContext: CanvasRenderingContext2D | null | undefined;

function motionFill(icon: SVGSVGElement) {
  if (colorContext === undefined) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    colorContext = canvas.getContext("2d", { willReadFrequently: true });
  }
  if (!colorContext) return "currentColor";
  // The source player converts the sidebar ink to opaque sRGB before drawing.
  colorContext.clearRect(0, 0, 1, 1);
  colorContext.fillStyle = getComputedStyle(icon).color;
  colorContext.fillRect(0, 0, 1, 1);
  const [red, green, blue] = colorContext.getImageData(0, 0, 1, 1).data;
  return `rgb(${red}, ${green}, ${blue})`;
}

// QrQM.r and xDDm, sidebar-new-chat. See NOTICE.source-sidebar-navigation.
export function SidebarNewChatIcon({ compact = false }: { compact?: boolean }) {
  const icon = useRef<SVGSVGElement>(null);
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const movement = useRef<SVGAnimateTransformElement>(null);
  const [fill, setFill] = useState<string | null>(null);
  const playing = fill !== null && !reducedMotion;

  useEffect(() => {
    const svg = icon.current;
    const button = svg?.closest("button");
    if (!svg || !button || reducedMotion) {
      setFill(null);
      return;
    }
    const focus = () => {
      const current = icon.current;
      if (current && button.matches(":focus-visible")) setFill(motionFill(current));
    };
    const stop = () => setFill(null);
    button.addEventListener("focus", focus);
    button.addEventListener("blur", stop);
    return () => {
      button.removeEventListener("focus", focus);
      button.removeEventListener("blur", stop);
    };
  }, [reducedMotion]);

  useEffect(() => {
    const animation = movement.current;
    const svg = icon.current;
    if (!playing || !animation || !svg) return;
    const stop = () => setFill(null);
    const observer = new MutationObserver(() => {
      const ink = motionFill(svg);
      setFill(current => current === null ? null : ink);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
    animation.addEventListener("endEvent", stop);
    return () => {
      observer.disconnect();
      animation.removeEventListener("endEvent", stop);
    };
  }, [playing]);

  if (compact && !playing) return <SourceNavigationNewChat ref={icon} size={16} aria-hidden="true" />;

  // Each play gets a new SVG timeline.
  return <svg key={playing ? "motion" : "static"} ref={icon}
    style={playing ? { transform: "translate3d(0, 0, 0)", pointerEvents: "none" } : undefined} aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
    {playing ? <g fill={fill}>
      <path transform="translate(10.05 9.949)" d="M-1.218,-6.782 C-1.218,-6.415 -1.516,-6.117 -1.883,-6.117 C-1.883,-6.117 -4.216,-6.117 -4.216,-6.117 C-5.321,-6.117 -6.218,-5.221 -6.218,-4.115 C-6.218,-4.115 -6.218,4.218 -6.218,4.218 C-6.218,5.323 -5.321,6.22 -4.216,6.22 C-4.216,6.22 4.117,6.22 4.117,6.22 C5.223,6.22 6.119,5.323 6.119,4.218 C6.119,4.218 6.119,1.885 6.119,1.885 C6.119,1.518 6.417,1.22 6.784,1.22 C7.151,1.22 7.449,1.518 7.449,1.885 C7.449,1.885 7.449,4.218 7.449,4.218 C7.449,6.058 5.957,7.55 4.117,7.55 C4.117,7.55 -4.216,7.55 -4.216,7.55 C-6.056,7.55 -7.548,6.058 -7.548,4.218 C-7.548,4.218 -7.548,-4.115 -7.548,-4.115 C-7.548,-5.955 -6.056,-7.447 -4.216,-7.447 C-4.216,-7.447 -1.883,-7.447 -1.883,-7.447 C-1.516,-7.447 -1.218,-7.149 -1.218,-6.782z" />
      <g>
        <animateTransform ref={movement} attributeName="transform" type="translate" dur={duration} values={positions} />
        <g>
          <animateTransform attributeName="transform" type="rotate" dur={duration} calcMode="spline"
            values="0;6;-6;0;0" keyTimes="0;0.35;0.65;0.975;1" keySplines=".333 0 .667 1;.333 0 .667 1;.333 0 .667 1;0 0 1 1" />
          <path transform="translate(3.252 -3.227)" d="M4.311,-5.898 C4.749,-6.33 5.454,-6.327 5.89,-5.892 C6.326,-5.455 6.327,-4.748 5.893,-4.31 C5.893,-4.31 0.73,0.893 0.73,0.893 C0.487,1.139 0.177,1.31 -0.161,1.385 C-0.161,1.385 -1.76,1.736 -1.76,1.736 C-1.76,1.736 -1.408,0.142 -1.408,0.142 C-1.333,-0.197 -1.161,-0.508 -0.913,-0.752 C-0.913,-0.752 4.311,-5.898 4.311,-5.898z M6.83,-6.832 C5.878,-7.784 4.336,-7.79 3.377,-6.845 C3.377,-6.845 -1.847,-1.699 -1.847,-1.699 C-2.278,-1.275 -2.577,-0.734 -2.707,-0.144 C-2.707,-0.144 -3.232,2.236 -3.232,2.236 C-3.361,2.817 -2.843,3.336 -2.262,3.208 C-2.262,3.208 0.125,2.684 0.125,2.684 C0.713,2.554 1.251,2.257 1.675,1.83 C1.675,1.83 6.837,-3.372 6.837,-3.372 C7.788,-4.33 7.784,-5.878 6.83,-6.832z" />
        </g>
      </g>
    </g> : <>
      <path d="M8.16675 2.50127C8.53391 2.50127 8.83161 2.7992 8.83179 3.16631C8.83179 3.53358 8.53402 3.83135 8.16675 3.83135H5.83374C4.72836 3.83135 3.83197 4.72797 3.83179 5.8333V14.1663C3.83179 15.2718 4.72825 16.1683 5.83374 16.1683H14.1667C15.2722 16.1683 16.1687 15.2718 16.1687 14.1663V11.8333C16.1689 11.4662 16.4666 11.1683 16.8337 11.1683C17.2007 11.1684 17.4986 11.4663 17.4988 11.8333V14.1663C17.4988 16.0063 16.0068 17.4983 14.1667 17.4983H5.83374C3.99371 17.4983 2.50171 16.0063 2.50171 14.1663V5.8333C2.50189 3.99343 3.99382 2.50127 5.83374 2.50127H8.16675Z" />
      <path fillRule="evenodd" clipRule="evenodd" d="M13.4265 3.10381C14.3857 2.15908 15.9276 2.16466 16.8796 3.11651C17.8339 4.07106 17.8372 5.61827 16.8865 6.57647L11.7244 11.7786C11.3005 12.2058 10.7622 12.5027 10.1746 12.6321L7.78784 13.1565C7.20661 13.2842 6.6889 12.766 6.81714 12.1849L7.34253 9.80498C7.47294 9.21426 7.77197 8.67391 8.20288 8.24932L13.4265 3.10381ZM15.9392 4.05694C15.5038 3.62172 14.7988 3.61907 14.3601 4.05108L9.13647 9.19659C8.88861 9.44077 8.71644 9.75138 8.64136 10.0911L8.28979 11.6849L9.88843 11.3333C10.2265 11.2588 10.5362 11.0878 10.78 10.8421L15.9421 5.63897C16.3769 5.20075 16.3756 4.49352 15.9392 4.05694Z" />
    </>}
  </svg>;
}
