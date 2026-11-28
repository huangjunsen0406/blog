<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="visible" class="image-viewer-overlay" @click.self="close">
        <div class="image-viewer-toolbar">
          <button class="toolbar-btn" @click="zoomOut" title="Zoom Out">
            <ZoomOut />
          </button>
          <button class="toolbar-btn" @click="zoomIn" title="Zoom In">
            <ZoomIn />
          </button>
          <button class="toolbar-btn" @click="reset" title="Reset">
            <Maximize />
          </button>
          <button class="toolbar-btn" @click="rotateLeft" title="Rotate Left">
            <RotateCcw />
          </button>
          <button class="toolbar-btn" @click="rotateRight" title="Rotate Right">
            <RotateCw />
          </button>
          <button class="toolbar-btn close-btn" @click="close" title="Close">
            <X />
          </button>
        </div>

        <button
          v-if="images.length > 1"
          class="nav-btn prev-btn"
          @click.stop="prev"
          aria-label="Previous image"
        >
          <ChevronLeft />
        </button>

        <button
          v-if="images.length > 1"
          class="nav-btn next-btn"
          @click.stop="next"
          aria-label="Next image"
        >
          <ChevronRight />
        </button>

        <div
          ref="canvasRef"
          class="image-viewer-canvas"
          @wheel.prevent="handleWheel"
          @mousedown="startDrag"
          @touchstart="handleTouchStart"
          @touchmove="handleTouchMove"
          @touchend="handleTouchEnd"
          @touchcancel="handleTouchEnd"
          @click="handleCanvasClick"
        >
          <img
            :src="currentImage"
            class="viewer-image"
            :style="imageStyle"
            @dragstart.prevent
            alt="Preview"
          />
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import {
  ZoomIn,
  ZoomOut,
  Maximize,
  RotateCcw,
  RotateCw,
  X,
  ChevronLeft,
  ChevronRight
} from 'lucide-vue-next';

const MIN_SCALE = 0.5;
const MAX_SCALE = 5;

const visible = ref(false);
const images = ref<string[]>([]);
const currentIndex = ref(0);
const canvasRef = ref<HTMLElement | null>(null);

const scale = ref(1);
const rotate = ref(0);
const offsetX = ref(0);
const offsetY = ref(0);

const isInteracting = ref(false);
let didMove = false;

const currentImage = computed(() => images.value[currentIndex.value] || '');

const imageStyle = computed(() => ({
  transform: `translate(${offsetX.value}px, ${offsetY.value}px) scale(${scale.value}) rotate(${rotate.value}deg)`,
  transition: isInteracting.value ? 'none' : 'transform 0.25s cubic-bezier(0.25, 0.8, 0.25, 1)',
}));

const clampScale = (val: number) => Math.min(Math.max(val, MIN_SCALE), MAX_SCALE);

const reset = () => {
  scale.value = 1;
  rotate.value = 0;
  offsetX.value = 0;
  offsetY.value = 0;
};

const close = () => {
  visible.value = false;
};

const zoomIn = () => {
  scale.value = clampScale(scale.value + 0.25);
};

const zoomOut = () => {
  scale.value = clampScale(scale.value - 0.25);
  if (scale.value <= 1) {
    offsetX.value = 0;
    offsetY.value = 0;
  }
};

const rotateLeft = () => {
  rotate.value -= 90;
};

const rotateRight = () => {
  rotate.value += 90;
};

const prev = () => {
  if (images.value.length <= 1) return;
  currentIndex.value = (currentIndex.value - 1 + images.value.length) % images.value.length;
  reset();
};

const next = () => {
  if (images.value.length <= 1) return;
  currentIndex.value = (currentIndex.value + 1) % images.value.length;
  reset();
};

const handleWheel = (e: WheelEvent) => {
  if (e.deltaY < 0) {
    zoomIn();
  } else {
    zoomOut();
  }
};

// Mouse drag functionality
let dragStartX = 0;
let dragStartY = 0;

const startDrag = (e: MouseEvent) => {
  if (e.button !== 0) return;
  isInteracting.value = true;
  didMove = false;
  dragStartX = e.clientX - offsetX.value;
  dragStartY = e.clientY - offsetY.value;
  window.addEventListener('mousemove', onDrag);
  window.addEventListener('mouseup', stopDrag);
};

const onDrag = (e: MouseEvent) => {
  if (!isInteracting.value) return;
  const nextX = e.clientX - dragStartX;
  const nextY = e.clientY - dragStartY;
  if (Math.abs(nextX - offsetX.value) > 3 || Math.abs(nextY - offsetY.value) > 3) {
    didMove = true;
  }
  offsetX.value = nextX;
  offsetY.value = nextY;
};

const stopDrag = () => {
  isInteracting.value = false;
  window.removeEventListener('mousemove', onDrag);
  window.removeEventListener('mouseup', stopDrag);
};

// Touch gestures: two-finger pinch zoom + pan, one-finger drag, double-tap zoom
let isPinching = false;
let initialPinchDistance = 0;
let initialPinchScale = 1;
let initialPinchMidX = 0;
let initialPinchMidY = 0;
let initialOffsetX = 0;
let initialOffsetY = 0;
let lastTapTime = 0;
let lastTapX = 0;
let lastTapY = 0;

const getTouchDistance = (t1: Touch, t2: Touch) =>
  Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

const getTouchMidpoint = (t1: Touch, t2: Touch) => ({
  x: (t1.clientX + t2.clientX) / 2,
  y: (t1.clientY + t2.clientY) / 2,
});

const handleTouchStart = (e: TouchEvent) => {
  if (e.touches.length === 2) {
    e.preventDefault();
    isPinching = true;
    isInteracting.value = true;
    didMove = true;

    const [t1, t2] = [e.touches[0], e.touches[1]];
    const mid = getTouchMidpoint(t1, t2);
    initialPinchDistance = getTouchDistance(t1, t2) || 1;
    initialPinchScale = scale.value;
    initialPinchMidX = mid.x;
    initialPinchMidY = mid.y;
    initialOffsetX = offsetX.value;
    initialOffsetY = offsetY.value;
  } else if (e.touches.length === 1) {
    isPinching = false;
    isInteracting.value = true;
    didMove = false;

    const touch = e.touches[0];
    dragStartX = touch.clientX - offsetX.value;
    dragStartY = touch.clientY - offsetY.value;
  }
};

const handleTouchMove = (e: TouchEvent) => {
  if (e.touches.length === 2) {
    e.preventDefault();
    const [t1, t2] = [e.touches[0], e.touches[1]];
    const currentDist = getTouchDistance(t1, t2);
    const currentMid = getTouchMidpoint(t1, t2);

    if (!isPinching) {
      isPinching = true;
      initialPinchDistance = currentDist || 1;
      initialPinchScale = scale.value;
      initialPinchMidX = currentMid.x;
      initialPinchMidY = currentMid.y;
      initialOffsetX = offsetX.value;
      initialOffsetY = offsetY.value;
      return;
    }

    const nextScale = clampScale(initialPinchScale * (currentDist / initialPinchDistance));
    const ratio = nextScale / initialPinchScale;

    const rect = canvasRef.value?.getBoundingClientRect();
    const cx = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
    const cy = rect ? rect.top + rect.height / 2 : window.innerHeight / 2;

    const dx = currentMid.x - initialPinchMidX;
    const dy = currentMid.y - initialPinchMidY;
    const relX = initialPinchMidX - cx - initialOffsetX;
    const relY = initialPinchMidY - cy - initialOffsetY;

    scale.value = nextScale;
    offsetX.value = initialOffsetX + dx + relX * (1 - ratio);
    offsetY.value = initialOffsetY + dy + relY * (1 - ratio);
    didMove = true;
  } else if (e.touches.length === 1 && !isPinching) {
    e.preventDefault();
    const touch = e.touches[0];
    const nextX = touch.clientX - dragStartX;
    const nextY = touch.clientY - dragStartY;
    if (Math.abs(nextX - offsetX.value) > 4 || Math.abs(nextY - offsetY.value) > 4) {
      didMove = true;
    }
    offsetX.value = nextX;
    offsetY.value = nextY;
  }
};

const handleTouchEnd = (e: TouchEvent) => {
  if (e.touches.length === 1) {
    // Smooth handoff from 2-finger pinch to 1-finger pan without jumping
    isPinching = false;
    const touch = e.touches[0];
    dragStartX = touch.clientX - offsetX.value;
    dragStartY = touch.clientY - offsetY.value;
    return;
  }

  if (e.touches.length === 0) {
    const wasPinching = isPinching;
    isPinching = false;
    isInteracting.value = false;

    // Double-tap to toggle zoom
    if (!wasPinching && !didMove && e.changedTouches.length === 1) {
      const touch = e.changedTouches[0];
      const now = Date.now();
      const tapDist = Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY);

      if (now - lastTapTime < 300 && tapDist < 30) {
        lastTapTime = 0;
        if (scale.value > 1.1) {
          reset();
        } else {
          const rect = canvasRef.value?.getBoundingClientRect();
          const cx = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
          const cy = rect ? rect.top + rect.height / 2 : window.innerHeight / 2;
          const targetScale = 2.5;
          scale.value = targetScale;
          offsetX.value = (cx - touch.clientX) * (targetScale - 1);
          offsetY.value = (cy - touch.clientY) * (targetScale - 1);
        }
        return;
      }

      lastTapTime = now;
      lastTapX = touch.clientX;
      lastTapY = touch.clientY;
    }

    // Snap back cleanly if pinched below 1x
    if (scale.value < 1) {
      scale.value = 1;
      offsetX.value = 0;
      offsetY.value = 0;
    }
  }
};

const handleCanvasClick = (e: MouseEvent) => {
  if (didMove) {
    didMove = false;
    return;
  }
  if (e.target === canvasRef.value) {
    close();
  }
};

// Keyboard navigation
const handleKeydown = (e: KeyboardEvent) => {
  if (!visible.value) return;
  if (e.key === 'Escape') close();
  if (e.key === 'ArrowLeft') prev();
  if (e.key === 'ArrowRight') next();
  if (e.key === 'ArrowUp') zoomIn();
  if (e.key === 'ArrowDown') zoomOut();
};

const handleDocumentClick = (e: MouseEvent) => {
  const target = e.target as HTMLElement | null;
  const img = target?.closest('.prose img') as HTMLImageElement | null;
  if (!img) return;

  const imgElements = Array.from(document.querySelectorAll('.prose img')) as HTMLImageElement[];
  if (imgElements.length === 0) return;

  images.value = imgElements.map((el) => el.currentSrc || el.src);
  const idx = imgElements.indexOf(img);
  currentIndex.value = idx >= 0 ? idx : 0;
  reset();
  visible.value = true;
};

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
  document.addEventListener('click', handleDocumentClick);

  document.querySelectorAll('.prose img').forEach((img) => {
    (img as HTMLElement).style.cursor = 'zoom-in';
  });
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
  document.removeEventListener('click', handleDocumentClick);
  window.removeEventListener('mousemove', onDrag);
  window.removeEventListener('mouseup', stopDrag);
});

watch(visible, (val) => {
  if (val) {
    document.body.style.overflow = 'hidden';
  } else {
    document.body.style.overflow = '';
  }
});
</script>

<style scoped>
.image-viewer-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background-color: rgba(0, 0, 0, 0.85);
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  user-select: none;
  touch-action: none;
}

.image-viewer-canvas {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  touch-action: none;
}

.viewer-image {
  max-width: 90vw;
  max-height: 90vh;
  object-fit: contain;
  cursor: grab;
  will-change: transform;
  transform-origin: center center;
  touch-action: none;
}

.viewer-image:active {
  cursor: grabbing;
}

.image-viewer-toolbar {
  position: absolute;
  top: 20px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  gap: 12px;
  background-color: rgba(0, 0, 0, 0.6);
  padding: 10px 20px;
  border-radius: 30px;
  z-index: 10000;
  backdrop-filter: blur(4px);
}

.toolbar-btn {
  background: transparent;
  border: none;
  color: white;
  cursor: pointer;
  padding: 8px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.2s;
}

.toolbar-btn:hover {
  background-color: rgba(255, 255, 255, 0.2);
}

.toolbar-btn svg {
  width: 20px;
  height: 20px;
}

.close-btn {
  margin-left: 8px;
  background-color: rgba(255, 0, 0, 0.4);
}
.close-btn:hover {
  background-color: rgba(255, 0, 0, 0.7);
}

.nav-btn {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  background-color: rgba(0, 0, 0, 0.5);
  color: white;
  border: none;
  width: 50px;
  height: 50px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 10000;
  transition: background-color 0.2s;
}

.nav-btn:hover {
  background-color: rgba(0, 0, 0, 0.8);
}

.nav-btn svg {
  width: 30px;
  height: 30px;
}

.prev-btn {
  left: 30px;
}

.next-btn {
  right: 30px;
}

@media (max-width: 768px) {
  .image-viewer-toolbar {
    top: 16px;
    gap: 6px;
    padding: 8px 12px;
    max-width: calc(100vw - 24px);
  }
  .toolbar-btn {
    padding: 6px;
  }
  .nav-btn {
    width: 40px;
    height: 40px;
  }
  .nav-btn svg {
    width: 24px;
    height: 24px;
  }
  .prev-btn {
    left: 12px;
  }
  .next-btn {
    right: 12px;
  }
}

/* Transitions */
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.3s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
