package app.ecoute.frenchlistening;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.Key;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 本地曲库的加密材料：32 字节随机密钥，用 Android Keystore 的 AES-GCM 密钥包裹后
 * 存放于 noBackupFilesDir（不进入备份，避免恢复出无法解密的半套数据）。
 *
 * <p>明文密钥只在进程内存中短暂存在，随后以 64 位小写十六进制交给 Node 进程。</p>
 */
final class LibraryKey {
    private static final String TAG = "EcouteKey";
    private static final String PROVIDER = "AndroidKeyStore";
    private static final String ALIAS = "ecoute.library.v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final String FILE_NAME = "library-key.bin";
    private static final int KEY_BYTES = 32;
    private static final int GCM_TAG_BITS = 128;
    private static final int GCM_IV_BYTES = 12;
    private static final byte FORMAT_VERSION = 1;

    private LibraryKey() {
    }

    static synchronized String getOrCreateHex(File noBackupDir) throws Exception {
        File file = new File(noBackupDir, FILE_NAME);
        if (file.isFile()) {
            try {
                byte[] material = unwrap(readAll(file));
                if (material.length == KEY_BYTES) {
                    String hex = hex(material);
                    Arrays.fill(material, (byte) 0);
                    return hex;
                }
            } catch (Exception error) {
                // Keystore 密钥失效或数据损坏：重新生成，旧下载内容不可读。
                Log.w(TAG, "库密钥无法解包，重新生成：" + error.getClass().getSimpleName());
            }
        }

        byte[] material = new byte[KEY_BYTES];
        new SecureRandom().nextBytes(material);
        if (!noBackupDir.isDirectory() && !noBackupDir.mkdirs()) {
            throw new IOException("无法创建 noBackupFilesDir");
        }
        writeAll(file, wrap(material));
        String hex = hex(material);
        Arrays.fill(material, (byte) 0);
        return hex;
    }

    private static SecretKey wrappingKey() throws Exception {
        KeyStore store = KeyStore.getInstance(PROVIDER);
        store.load(null);
        Key existing = null;
        try {
            existing = store.getKey(ALIAS, null);
        } catch (Exception error) {
            Log.w(TAG, "Keystore 密钥读取失败，重建：" + error.getClass().getSimpleName());
            try {
                store.deleteEntry(ALIAS);
            } catch (Exception ignored) {
                // 删除失败时下面的生成会再次报错，由调用方处理。
            }
        }
        if (existing instanceof SecretKey) return (SecretKey) existing;

        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER);
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(false)
                .build());
        return generator.generateKey();
    }

    private static byte[] wrap(byte[] material) throws Exception {
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, wrappingKey());
        byte[] iv = cipher.getIV();
        if (iv == null || iv.length != GCM_IV_BYTES) throw new IOException("异常的 GCM IV");
        byte[] ciphertext = cipher.doFinal(material);
        ByteArrayOutputStream output = new ByteArrayOutputStream(2 + iv.length + ciphertext.length);
        output.write(FORMAT_VERSION);
        output.write(iv.length);
        output.write(iv);
        output.write(ciphertext);
        return output.toByteArray();
    }

    private static byte[] unwrap(byte[] blob) throws Exception {
        if (blob.length < 3 + GCM_IV_BYTES) throw new IOException("密钥文件损坏");
        int version = blob[0] & 0xff;
        int ivLength = blob[1] & 0xff;
        if (version != FORMAT_VERSION || ivLength != GCM_IV_BYTES) throw new IOException("不支持的密钥格式");
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.DECRYPT_MODE, wrappingKey(),
                new GCMParameterSpec(GCM_TAG_BITS, blob, 2, ivLength));
        return cipher.doFinal(blob, 2 + ivLength, blob.length - 2 - ivLength);
    }

    static String hex(byte[] bytes) {
        char[] alphabet = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int index = 0; index < bytes.length; index += 1) {
            int value = bytes[index] & 0xff;
            out[index * 2] = alphabet[value >>> 4];
            out[index * 2 + 1] = alphabet[value & 0x0f];
        }
        return new String(out);
    }

    private static byte[] readAll(File file) throws IOException {
        try (InputStream input = new FileInputStream(file)) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[4 * 1024];
            int read;
            while ((read = input.read(chunk)) > 0) buffer.write(chunk, 0, read);
            return buffer.toByteArray();
        }
    }

    private static void writeAll(File file, byte[] data) throws IOException {
        File temp = new File(file.getPath() + ".part");
        try (OutputStream output = new FileOutputStream(temp)) {
            output.write(data);
            output.flush();
        }
        if (file.exists() && !file.delete()) throw new IOException("无法替换 " + file.getName());
        if (!temp.renameTo(file)) throw new IOException("无法写入 " + file.getName());
    }
}
