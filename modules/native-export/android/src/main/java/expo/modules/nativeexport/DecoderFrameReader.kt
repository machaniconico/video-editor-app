package expo.modules.nativeexport

import android.graphics.Bitmap
import android.graphics.SurfaceTexture
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.EGLSurface
import android.opengl.GLES11Ext
import android.opengl.GLES20
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import java.io.Closeable
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

// Reads one decoded frame back as RGB the way played frames get it: the decoder renders to a Surface,
// and GL samples that as an external texture. The device's own YUV conversion applies, which need not
// match the matrix the stream is tagged with.
//
// Single use. It owns a GL context on the calling thread, so create, read and close it on one thread, and
// release the decoder before closing it.
internal class DecoderFrameReader : Closeable {
  private val frameArrived = Semaphore(0)
  private var display: EGLDisplay = EGL14.EGL_NO_DISPLAY
  private var context: EGLContext = EGL14.EGL_NO_CONTEXT
  private var placeholder: EGLSurface = EGL14.EGL_NO_SURFACE
  private var decoderTexture = 0
  private var surfaceTexture: SurfaceTexture? = null
  private var listenerThread: HandlerThread? = null
  private var output: Surface? = null

  // Where the decoder renders.
  val surface: Surface get() = checkNotNull(output)

  init {
    try {
      createContext()
      createSurface()
    } catch (failure: Throwable) {
      close()
      throw failure
    }
  }

  // The frame just released to `surface`, `width` x `height` as stored (not rotated), top row first.
  fun read(width: Int, height: Int, checkCancelled: () -> Unit): Bitmap {
    var polls = 0
    while (!frameArrived.tryAcquire(POLL_MS, TimeUnit.MILLISECONDS)) {
      checkCancelled()
      check(++polls < MAX_POLLS) { "The decoded frame did not arrive" }
    }
    checkCancelled()
    val source = checkNotNull(surfaceTexture)
    source.updateTexImage()
    // Maps to the picture inside the decoder's buffer, leaving out its padding.
    val transform = FloatArray(16)
    source.getTransformMatrix(transform)
    draw(transform, width, height)
    checkCancelled()
    val pixels = ByteBuffer.allocateDirect(width * height * 4).order(ByteOrder.nativeOrder())
    GLES20.glReadPixels(0, 0, width, height, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, pixels)
    checkGl()
    checkCancelled()
    pixels.rewind()
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    bitmap.copyPixelsFromBuffer(pixels)
    return bitmap
  }

  private fun createContext() {
    val found = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
    check(found != EGL14.EGL_NO_DISPLAY) { "No EGL display" }
    val version = IntArray(2)
    check(EGL14.eglInitialize(found, version, 0, version, 1)) { "EGL did not initialize" }
    display = found
    val attributes = intArrayOf(
      EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT,
      EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
      EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_ALPHA_SIZE, 8,
      EGL14.EGL_NONE
    )
    val configs = arrayOfNulls<EGLConfig>(1)
    val count = IntArray(1)
    check(EGL14.eglChooseConfig(display, attributes, 0, configs, 0, 1, count, 0) && count[0] > 0) { "No EGL config" }
    context = EGL14.eglCreateContext(
      display, configs[0], EGL14.EGL_NO_CONTEXT,
      intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0
    )
    check(context != EGL14.EGL_NO_CONTEXT) { "No EGL context" }
    // The frame is drawn into a framebuffer of its own size, so the context's surface can be tiny.
    placeholder = EGL14.eglCreatePbufferSurface(
      display, configs[0], intArrayOf(EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE), 0
    )
    check(placeholder != EGL14.EGL_NO_SURFACE) { "No EGL surface" }
    check(EGL14.eglMakeCurrent(display, placeholder, placeholder, context)) { "EGL context not current" }
  }

  private fun createSurface() {
    decoderTexture = createTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES)
    checkGl()
    // The reading thread blocks while it waits, so the notification needs another one.
    val thread = HandlerThread("NativeExportFrame").apply { start() }
    listenerThread = thread
    val texture = SurfaceTexture(decoderTexture)
    surfaceTexture = texture
    texture.setOnFrameAvailableListener({ frameArrived.release() }, Handler(thread.looper))
    output = Surface(texture)
  }

  // The framebuffer, textures and program live until the context is destroyed.
  private fun draw(transform: FloatArray, width: Int, height: Int) {
    val limit = IntArray(1)
    GLES20.glGetIntegerv(GLES20.GL_MAX_TEXTURE_SIZE, limit, 0)
    check(width in 1..limit[0] && height in 1..limit[0]) { "Unsupported frame size ${width}x$height" }

    val target = createTexture(GLES20.GL_TEXTURE_2D)
    GLES20.glTexImage2D(
      GLES20.GL_TEXTURE_2D, 0, GLES20.GL_RGBA, width, height, 0, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, null
    )
    val framebuffer = IntArray(1)
    GLES20.glGenFramebuffers(1, framebuffer, 0)
    GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, framebuffer[0])
    GLES20.glFramebufferTexture2D(
      GLES20.GL_FRAMEBUFFER, GLES20.GL_COLOR_ATTACHMENT0, GLES20.GL_TEXTURE_2D, target, 0
    )
    check(GLES20.glCheckFramebufferStatus(GLES20.GL_FRAMEBUFFER) == GLES20.GL_FRAMEBUFFER_COMPLETE) {
      "Framebuffer incomplete"
    }

    val program = GLES20.glCreateProgram()
    GLES20.glAttachShader(program, shader(GLES20.GL_VERTEX_SHADER, VERTEX_SHADER))
    GLES20.glAttachShader(program, shader(GLES20.GL_FRAGMENT_SHADER, FRAGMENT_SHADER))
    GLES20.glLinkProgram(program)
    val status = IntArray(1)
    GLES20.glGetProgramiv(program, GLES20.GL_LINK_STATUS, status, 0)
    check(status[0] == GLES20.GL_TRUE) { GLES20.glGetProgramInfoLog(program) }
    GLES20.glUseProgram(program)
    GLES20.glViewport(0, 0, width, height)
    GLES20.glUniformMatrix4fv(GLES20.glGetUniformLocation(program, "uTransform"), 1, false, transform, 0)
    GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
    GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, decoderTexture)
    GLES20.glUniform1i(GLES20.glGetUniformLocation(program, "uFrame"), 0)
    attribute(program, "aPosition", floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f))
    // Upside down in GL terms, so that glReadPixels, which starts at the bottom, returns the top row first.
    attribute(program, "aTexCoord", floatArrayOf(0f, 1f, 1f, 1f, 0f, 0f, 1f, 0f))
    GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
    checkGl()
  }

  private fun createTexture(type: Int): Int {
    val id = IntArray(1)
    GLES20.glGenTextures(1, id, 0)
    GLES20.glBindTexture(type, id[0])
    GLES20.glTexParameteri(type, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
    GLES20.glTexParameteri(type, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
    GLES20.glTexParameteri(type, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
    GLES20.glTexParameteri(type, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
    return id[0]
  }

  private fun shader(type: Int, source: String): Int {
    val shader = GLES20.glCreateShader(type)
    GLES20.glShaderSource(shader, source)
    GLES20.glCompileShader(shader)
    val status = IntArray(1)
    GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, status, 0)
    check(status[0] == GLES20.GL_TRUE) { GLES20.glGetShaderInfoLog(shader) }
    return shader
  }

  private fun attribute(program: Int, name: String, values: FloatArray) {
    val buffer = ByteBuffer.allocateDirect(values.size * 4).order(ByteOrder.nativeOrder()).asFloatBuffer()
    buffer.put(values)
    buffer.position(0)
    val location = GLES20.glGetAttribLocation(program, name)
    GLES20.glEnableVertexAttribArray(location)
    GLES20.glVertexAttribPointer(location, 2, GLES20.GL_FLOAT, false, 0, buffer)
  }

  private fun checkGl() {
    val error = GLES20.glGetError()
    check(error == GLES20.GL_NO_ERROR) { "GL error $error" }
  }

  override fun close() {
    output?.release()
    output = null
    surfaceTexture?.release()
    surfaceTexture = null
    listenerThread?.quitSafely()
    listenerThread = null
    if (display == EGL14.EGL_NO_DISPLAY) return
    EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT)
    if (placeholder != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(display, placeholder)
    if (context != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(display, context)
    EGL14.eglReleaseThread()
    // Balances eglInitialize. Android counts these, so other users of the display keep it.
    EGL14.eglTerminate(display)
    display = EGL14.EGL_NO_DISPLAY
  }

  private companion object {
    const val POLL_MS = 10L
    // About ten seconds.
    const val MAX_POLLS = 1_000

    const val VERTEX_SHADER = """
attribute vec2 aPosition;
attribute vec2 aTexCoord;
uniform mat4 uTransform;
varying vec2 vTexCoord;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
  vTexCoord = (uTransform * vec4(aTexCoord, 0.0, 1.0)).xy;
}
"""

    const val FRAGMENT_SHADER = """#extension GL_OES_EGL_image_external : require
precision highp float;
uniform samplerExternalOES uFrame;
varying vec2 vTexCoord;
void main() {
  gl_FragColor = texture2D(uFrame, vTexCoord);
}
"""
  }
}
