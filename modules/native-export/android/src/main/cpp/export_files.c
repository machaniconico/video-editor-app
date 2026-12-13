#include <errno.h>
#include <fcntl.h>
#include <jni.h>
#include <linux/fs.h>
#include <sys/syscall.h>
#include <unistd.h>

// Matches RENAME_EXCLUSIVE_UNSUPPORTED in ExportFiles.kt.
#define RENAME_EXCLUSIVE_UNSUPPORTED (-1)

JNIEXPORT jint JNICALL Java_expo_modules_nativeexport_ExportFiles_renameExclusive(
    JNIEnv *env, jobject instance, jbyteArray source, jbyteArray destination) {
  jbyte *from = (*env)->GetByteArrayElements(env, source, NULL);
  if (from == NULL) return ENOMEM;
  jbyte *to = (*env)->GetByteArrayElements(env, destination, NULL);
  int error = ENOMEM;
  if (to != NULL) {
    // Bionic exposes renameat2 from API 30. The syscall also works on older
    // Android releases with a supporting kernel and filesystem.
    error = syscall(SYS_renameat2, AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE) == 0
        ? 0 : errno;
    if (error == ENOSYS || error == EINVAL) error = RENAME_EXCLUSIVE_UNSUPPORTED;
    (*env)->ReleaseByteArrayElements(env, destination, to, JNI_ABORT);
  }
  (*env)->ReleaseByteArrayElements(env, source, from, JNI_ABORT);
  return error;
}
