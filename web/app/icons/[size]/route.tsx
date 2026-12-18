import { ImageResponse } from "next/og";

// App icons drawn at build time: /icons/180 (Apple), /icons/192, /icons/512, and /icons/512m
// (maskable: the glyph inside the safe zone on a full-bleed background).
const SIZES = ["96", "180", "192", "512", "192m", "512m"];

export function generateStaticParams() {
  return SIZES.map((size) => ({ size }));
}

export async function GET(_: Request, { params }: { params: Promise<{ size: string }> }) {
  const { size: raw } = await params;
  if (!SIZES.includes(raw)) return new Response("not found", { status: 404 });
  const maskable = raw.endsWith("m");
  const size = Number(raw.replace("m", ""));
  const glyph = Math.round(size * (maskable ? 0.42 : 0.56));
  const radius = maskable ? 0 : Math.round(size * 0.225);
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center",
        background: "linear-gradient(135deg, #7b6cff 0%, #5b5bd6 55%, #3e8bdb 100%)", borderRadius: radius }}>
        <svg width={glyph} height={glyph} viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 18V5" />
          <path d="M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4" />
          <path d="M17.598 6.5A3 3 0 1 0 12 5a3 3 0 1 0-5.598 1.5" />
          <path d="M17.997 5.125a4 4 0 0 1 2.526 5.77" />
          <path d="M18 18a4 4 0 0 0 2-7.464" />
          <path d="M19.967 17.483A4 4 0 1 1 12 18a4 4 0 1 1-7.967-.517" />
          <path d="M6 18a4 4 0 0 1-2-7.464" />
          <path d="M6.003 5.125a4 4 0 0 0-2.526 5.77" />
        </svg>
      </div>
    ),
    { width: size, height: size },
  );
}
