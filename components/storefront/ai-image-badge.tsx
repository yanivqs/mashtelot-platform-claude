import { AI_IMAGE_LABEL, isAiImage } from '@/lib/ai-image';

/** תווית "תמונה להמחשה" על תמונת AI (ההורה חייב להיות relative). */
export function AiImageBadge({ src, className = 'bottom-2 left-2 text-[11px]' }: { src: string | null | undefined; className?: string }) {
  if (!isAiImage(src)) return null;
  return (
    <span className={`pointer-events-none absolute rounded-md bg-black/60 px-2 py-0.5 font-medium text-white ${className}`}>
      {AI_IMAGE_LABEL}
    </span>
  );
}
