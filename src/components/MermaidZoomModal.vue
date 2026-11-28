<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="visible" class="mermaid-viewer-overlay" @click.self="close">
        <div class="mermaid-viewer-toolbar">
          <button class="toolbar-btn" @click="zoomOut" title="Zoom Out">
            <ZoomOut />
          </button>
          <button class="toolbar-btn" @click="zoomIn" title="Zoom In">
            <ZoomIn />
          </button>
          <button class="toolbar-btn" @click="reset" title="Reset">
            <Maximize />
          </button>
          <button class="toolbar-btn close-btn" @click="close" title="Close">
            <X />
          </button>
        </div>

        <div class="mermaid-viewer-canvas" ref="canvasRef">
          <div ref="contentRef" class="mermaid-content-wrapper" v-html="svgContent"></div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted, watch, nextTick } from 'vue';
import Panzoom, { type PanzoomObject } from '@panzoom/panzoom';
import { ZoomIn, ZoomOut, Maximize, X } from 'lucide-vue-next';

const visible = ref(false);
const svgContent = ref('');
const canvasRef = ref<HTMLElement | null>(null);
const contentRef = ref<HTMLElement | null>(null);
let pz: PanzoomObject | null = null;
let wheelHandler: ((e: WheelEvent) => void) | null = null;

const cleanupPanZoom = () => {
  if (canvasRef.value && wheelHandler) {
    canvasRef.value.removeEventListener('wheel', wheelHandler);
    wheelHandler = null;
  }
  if (pz) {
    pz.destroy();
    pz = null;
  }
};

const close = () => {
  visible.value = false;
  cleanupPanZoom();
};

const initPanZoom = () => {
  cleanupPanZoom();
  if (!contentRef.value || !canvasRef.value) return;

  requestAnimationFrame(() => {
    if (!contentRef.value || !canvasRef.value) return;

    const svgEl = contentRef.value.querySelector('svg');
    if (!svgEl) return;

    // Parse intrinsic SVG size from viewBox (fallback to bounding box)
    let intrinsicWidth = 0;
    let intrinsicHeight = 0;

    const viewBox = svgEl.getAttribute('viewBox');
    if (viewBox) {
      const parts = viewBox.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        intrinsicWidth = parts[2];
        intrinsicHeight = parts[3];
      }
    }

    if (!intrinsicWidth || !intrinsicHeight) {
      const rect = svgEl.getBoundingClientRect();
      intrinsicWidth = rect.width || 800;
      intrinsicHeight = rect.height || 600;
    }

    // Remove Mermaid's max-width limit and size wrapper to intrinsic dimensions
    svgEl.style.maxWidth = 'none';
    svgEl.style.width = `${intrinsicWidth}px`;
    svgEl.style.height = `${intrinsicHeight}px`;
    svgEl.style.display = 'block';

    contentRef.value.style.width = `${intrinsicWidth}px`;
    contentRef.value.style.height = `${intrinsicHeight}px`;

    const canvasRect = canvasRef.value.getBoundingClientRect();
    const viewportW = canvasRect.width || window.innerWidth;
    const viewportH = canvasRect.height || window.innerHeight;

    // Compute scale to fit nicely inside viewport (both mobile and desktop)
    const scaleX = (viewportW * 0.92) / intrinsicWidth;
    const scaleY = (viewportH * 0.84) / intrinsicHeight;
    const fitScale = Math.min(scaleX, scaleY, 1.5);

    // Because .mermaid-viewer-canvas is flex-centered, (0, 0) keeps the diagram
    // dead-center on every viewport size regardless of fitScale.
    pz = Panzoom(contentRef.value, {
      maxScale: Math.max(6, fitScale * 6),
      minScale: Math.min(0.1, fitScale * 0.5),
      startX: 0,
      startY: 0,
      startScale: fitScale,
      canvas: true,
      pinchAndPan: true,
      origin: '50% 50%',
    });

    wheelHandler = (e: WheelEvent) => {
      pz?.zoomWithWheel(e);
    };
    canvasRef.value.addEventListener('wheel', wheelHandler, { passive: false });
  });
};

const zoomIn = () => {
  pz?.zoomIn();
};

const zoomOut = () => {
  pz?.zoomOut();
};

const reset = () => {
  pz?.reset();
};

// Keyboard navigation
const handleKeydown = (e: KeyboardEvent) => {
  if (!visible.value) return;
  if (e.key === 'Escape') close();
  if (e.key === 'ArrowUp') zoomIn();
  if (e.key === 'ArrowDown') zoomOut();
};

const handleDocumentClick = (e: MouseEvent) => {
  const target = e.target as HTMLElement | null;
  const mermaidEl = target?.closest('.prose .mermaid') as HTMLElement | null;
  if (!mermaidEl || !mermaidEl.querySelector('svg')) return;

  svgContent.value = mermaidEl.innerHTML;
  visible.value = true;
};

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
  document.addEventListener('click', handleDocumentClick);
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
  document.removeEventListener('click', handleDocumentClick);
  cleanupPanZoom();
});

watch(visible, async (val) => {
  if (val) {
    document.body.style.overflow = 'hidden';
    await nextTick();
    initPanZoom();
  } else {
    document.body.style.overflow = '';
  }
});
</script>

<style scoped>
.mermaid-viewer-overlay {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  background-color: #f8f9fa;
  z-index: 9999;
  touch-action: none;
}

/* Dark mode support: Mermaid renders in dark theme automatically via data-theme="dark" */
:global(.dark) .mermaid-viewer-overlay {
  background-color: #0f172a;
}

.mermaid-viewer-toolbar {
  position: absolute;
  top: 20px;
  right: 20px;
  display: flex;
  gap: 10px;
  z-index: 10000;
  background: white;
  padding: 8px;
  border-radius: 8px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.1);
  border: 1px solid #e5e7eb;
}

:global(.dark) .mermaid-viewer-toolbar {
  background: #1e293b;
  border-color: #334155;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.4);
}

.toolbar-btn {
  background: none;
  border: none;
  color: #4b5563;
  cursor: pointer;
  padding: 8px;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color 0.2s, color 0.2s;
}

:global(.dark) .toolbar-btn {
  color: #cbd5e1;
}

.toolbar-btn:hover {
  background-color: #f3f4f6;
  color: #111827;
}

:global(.dark) .toolbar-btn:hover {
  background-color: #334155;
  color: #f8fafc;
}

.close-btn {
  color: #ef4444;
}

.close-btn:hover {
  background-color: #fee2e2;
  color: #dc2626;
}

:global(.dark) .close-btn:hover {
  background-color: rgba(239, 68, 68, 0.2);
  color: #fca5a5;
}

.mermaid-viewer-canvas {
  width: 100%;
  height: 100%;
  position: absolute;
  top: 0;
  left: 0;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: grab;
  touch-action: none;
}

.mermaid-viewer-canvas:active {
  cursor: grabbing;
}

.mermaid-content-wrapper {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  transform-origin: center center;
  touch-action: none;
}

.mermaid-content-wrapper :deep(svg) {
  max-width: none !important;
}

/* Global transitions */
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.3s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
