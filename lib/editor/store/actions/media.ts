import {
  importedVideoDurationMs,
  keyframeTrackEndMs,
  MAX_DURATION_MS,
  MIN_DURATION_MS,
  resolveRippleDrop,
  videoTrackEndMs,
} from "../../animation-timeline"
import type { CanvasState, VideoTimelineClip } from "../../state-types"
import { getCanvasAnimation } from "../animation-helpers"
import { makeId } from "../canvas-helpers"
import { computeNextLayerZ } from "../layer-stack"
import type { CommitContext } from "../commit-context"
import type { EditorActions } from "../types"

const DEFAULT_VIDEO_CLIPS: VideoTimelineClip[] = [
  { id: "video-main", timelineStartMs: 0, startMs: 0, endMs: null },
]

/**
 * Fit the animation timeline to the video track after a trim. `durationMs` is
 * stamped with the full source length when the video is imported, and both the
 * player and the export read it rather than the clips — so without this a
 * two-second trim still renders the whole original, the tail holding the clip's
 * last painted frame.
 *
 * The timeline's length is still the user's to set with the end handle, so this
 * only reacts when the track's end actually moves (a mute, a selection, a
 * dropped-where-it-was drag must not disturb it), and once the duration no
 * longer matches the track it has been set by hand: a shrinking track may then
 * pull it in, while a growing one leaves it exactly where it was. Returns null
 * when nothing should change, including for an open-ended section whose true
 * length the store cannot know.
 */
const fitDurationToContent = (
  canvas: CanvasState,
  videoClips: readonly VideoTimelineClip[],
  mediaDurationMs?: number
) => {
  const nextEnd = videoTrackEndMs(videoClips, mediaDurationMs)
  if (nextEnd === null) return null
  const previousEnd = videoTrackEndMs(
    canvas.videoClips ?? DEFAULT_VIDEO_CLIPS,
    mediaDurationMs
  )
  if (previousEnd === nextEnd) return null
  const animation = getCanvasAnimation(canvas)
  // Import snaps the end handle to 100 ms. Only an open track still
  // ending at the source length can inherit that rounded duration.
  const follows =
    previousEnd === null ||
    previousEnd === animation.durationMs ||
    (previousEnd === mediaDurationMs &&
      (canvas.videoClips ?? DEFAULT_VIDEO_CLIPS).some(
        (clip) => clip.endMs === null
      ) &&
      importedVideoDurationMs(previousEnd) === animation.durationMs)
  const grew = previousEnd !== null && nextEnd > previousEnd
  const handSet = grew
    ? animation.durationMs
    : Math.min(animation.durationMs, nextEnd)
  const durationMs = Math.min(
    MAX_DURATION_MS,
    Math.max(
      MIN_DURATION_MS,
      follows ? nextEnd : handSet,
      keyframeTrackEndMs(animation.clips)
    )
  )
  return durationMs === animation.durationMs
    ? null
    : { animation: { ...animation, durationMs } }
}

export const createMediaActions = ({
  get,
  commitCanvas,
  commitCanvasEffect,
}: CommitContext) =>
  ({
    setScreenshot: (screenshot, canvasId) => {
      commitCanvas(
        canvasId,
        (canvas) => ({
          screenshot,
          originalScreenshot: screenshot,
          lastCropRegion: null,
          fullPageCapture: null,
          videoClips: null,
          // A screenshot replaces any tweet as the canvas's main content.
          tweet: screenshot ? null : canvas.tweet,
          objectFit: canvas.objectFit ?? "contain",
          screenshotLayer: {
            ...canvas.screenshotLayer,
            zIndex:
              screenshot && !canvas.screenshot
                ? computeNextLayerZ(canvas)
                : canvas.screenshotLayer.zIndex,
            hidden: false,
          },
        }),
        null
      )
    },
    setFullPageScreenshot: (src, canvasId) => {
      commitCanvas(
        canvasId,
        (canvas) => ({
          screenshot: src,
          originalScreenshot: src,
          lastCropRegion: null,
          fullPageCapture: src ? { scrollPosition: 0 } : null,
          videoClips: null,
          // A URL capture replaces any tweet as the canvas's main content.
          tweet: src ? null : canvas.tweet,
          objectFit: canvas.objectFit ?? "contain",
          screenshotLayer: {
            ...canvas.screenshotLayer,
            zIndex:
              src && !canvas.screenshot
                ? computeNextLayerZ(canvas)
                : canvas.screenshotLayer.zIndex,
            hidden: false,
          },
        }),
        null
      )
    },
    setFullPageScreenshotScrollPosition: (scrollPosition, canvasId) =>
      commitCanvas(
        canvasId,
        (canvas) => ({
          fullPageCapture: canvas.fullPageCapture
            ? { scrollPosition: Math.max(0, Math.min(100, scrollPosition)) }
            : canvas.fullPageCapture,
        }),
        "full-page-scroll"
      ),
    applyCroppedScreenshot: (s, region, canvasId) =>
      commitCanvas(
        canvasId,
        { screenshot: s, lastCropRegion: region, fullPageCapture: null },
        "applyCroppedScreenshot"
      ),
    setScreenshotCropRegion: (region, canvasId) =>
      commitCanvasEffect(
        canvasId,
        (canvas) => ({
          lastCropRegion: region,
          fullPageCapture: region ? null : canvas.fullPageCapture,
        }),
        "setScreenshotCropRegion",
        "crop"
      ),
    updateVideoClip: (id, patch, canvasId) =>
      commitCanvas(
        canvasId,
        (canvas) => {
          const clips = canvas.videoClips ?? DEFAULT_VIDEO_CLIPS
          const videoClips = clips.map((clip) =>
            clip.id === id ? { ...clip, ...patch } : clip
          )
          return { videoClips, ...fitDurationToContent(canvas, videoClips) }
        },
        "video-trim"
      ),
    splitVideoClip: (id, atMs, canvasId) => {
      let newId: string | null = null
      commitCanvas(
        canvasId,
        (canvas) => {
          const clips = canvas.videoClips ?? DEFAULT_VIDEO_CLIPS
          const clip = clips.find((item) => item.id === id)
          if (
            !clip ||
            atMs <= clip.startMs ||
            (clip.endMs !== null && atMs >= clip.endMs)
          ) {
            return {}
          }
          newId = makeId()
          const videoClips = clips.flatMap((item) =>
            item.id === id
              ? [
                  { ...item, endMs: atMs },
                  {
                    ...item,
                    id: newId!,
                    timelineStartMs:
                      (item.timelineStartMs ?? item.startMs) +
                      (atMs - item.startMs),
                    startMs: atMs,
                  },
                ]
              : [item]
          )
          return { videoClips, ...fitDurationToContent(canvas, videoClips) }
        },
        "video-split"
      )
      return newId
    },
    duplicateVideoClip: (id, durationMs, canvasId, mediaDurationMs) => {
      const state = get().present
      const resolvedId = canvasId ?? state.activeCanvasId
      const canvas = state.canvases.find((c) => c.id === resolvedId)
      if (
        !canvas ||
        !Number.isFinite(durationMs) ||
        durationMs <= 0 ||
        (mediaDurationMs !== undefined &&
          (!Number.isFinite(mediaDurationMs) || mediaDurationMs <= 0))
      )
        return null

      const clips = canvas.videoClips ?? DEFAULT_VIDEO_CLIPS
      const source = clips.find((clip) => clip.id === id)
      if (!source) return null
      const sourceStart = source.timelineStartMs ?? source.startMs
      const insertAt = sourceStart + durationMs
      // resolveRippleDrop clamps drags at the timeline edge. A copy must
      // fit after its source, never slide back on top of it.
      if (insertAt + durationMs > MAX_DURATION_MS) return null

      const others = clips
        .filter((clip) => clip.id !== id)
        .map((clip) => ({
          startMs: clip.timelineStartMs ?? clip.startMs,
          durationMs:
            (clip.endMs ?? mediaDurationMs ?? Infinity) - clip.startMs,
        }))
      const { startMs, shiftAfterMs, shiftMs } = resolveRippleDrop(
        insertAt,
        durationMs,
        others,
        MAX_DURATION_MS
      )
      if (startMs !== insertAt) return null
      if (
        shiftMs > 0 &&
        others.some(
          (clip) =>
            clip.startMs >= shiftAfterMs &&
            clip.startMs + clip.durationMs + shiftMs > MAX_DURATION_MS
        )
      )
        return null

      const newId = makeId()
      const endMs = source.endMs ?? source.startMs + durationMs
      const videoClips = [
        ...clips.map((clip) => {
          if (clip.id === id) return { ...clip, endMs }
          const timelineStartMs = clip.timelineStartMs ?? clip.startMs
          return timelineStartMs < shiftAfterMs
            ? clip
            : { ...clip, timelineStartMs: timelineStartMs + shiftMs }
        }),
        { ...source, id: newId, endMs, timelineStartMs: startMs },
      ]
      commitCanvas(
        resolvedId,
        {
          videoClips,
          ...fitDurationToContent(canvas, videoClips, mediaDurationMs),
        },
        "video-duplicate"
      )
      return newId
    },
    removeVideoClips: (ids, canvasId) =>
      commitCanvas(
        canvasId,
        (canvas) => {
          const clips = canvas.videoClips ?? DEFAULT_VIDEO_CLIPS
          const kept = clips.filter((clip) => !ids.includes(clip.id))
          return kept.length > 0
            ? { videoClips: kept, ...fitDurationToContent(canvas, kept) }
            : {
                screenshot: null,
                originalScreenshot: null,
                videoClips: null,
                fullPageCapture: null,
              }
        },
        "video-delete"
      ),
  }) satisfies Partial<EditorActions>
