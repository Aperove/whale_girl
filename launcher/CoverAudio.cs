using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace WhaleLauncher;

public static class CoverAudio
{
    public const long MaxBytes = 64L * 1024 * 1024;
    private const uint FileAttributeReparsePoint = 0x400;
    private const uint VolumeNameDos = 0;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(
        SafeFileHandle file, StringBuilder path, uint pathLength, uint flags);

    private static string NormalizePath(string path)
    {
        var full = Path.GetFullPath(path);
        if (full.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
            full = @"\\" + full.Substring(8);
        else if (full.StartsWith(@"\\?\", StringComparison.Ordinal))
            full = full.Substring(4);
        return Path.TrimEndingDirectorySeparator(full);
    }

    private static bool SamePath(string left, string right)
        => string.Equals(NormalizePath(left), NormalizePath(right), StringComparison.OrdinalIgnoreCase);

    public static bool PathHasNoReparsePoint(string path, bool leafMayNotExist = false)
    {
        try
        {
            var current = NormalizePath(path);
            if (leafMayNotExist && !File.Exists(current) && !Directory.Exists(current))
                current = Path.GetDirectoryName(current);
            while (!string.IsNullOrEmpty(current))
            {
                if (!File.Exists(current) && !Directory.Exists(current)) return false;
                var attributes = File.GetAttributes(current);
                if ((attributes & FileAttributes.ReparsePoint) != 0) return false;
                var parent = Path.GetDirectoryName(current);
                if (string.IsNullOrEmpty(parent) || SamePath(parent, current)) break;
                current = parent;
            }
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static string FinalPath(SafeFileHandle handle)
    {
        var length = GetFinalPathNameByHandle(handle, null, 0, VolumeNameDos);
        if (length == 0) throw new IOException("无法读取文件句柄路径");
        var buffer = new StringBuilder((int)length + 1);
        var written = GetFinalPathNameByHandle(handle, buffer, (uint)buffer.Capacity, VolumeNameDos);
        if (written == 0 || written >= buffer.Capacity) throw new IOException("无法校验文件句柄路径");
        return NormalizePath(buffer.ToString());
    }

    private static FileStream OpenLocked(string file)
    {
        var expected = NormalizePath(file);
        if (!PathHasNoReparsePoint(expected))
            throw new InvalidDataException("翻唱任务路径包含重解析点");
        var stream = new FileStream(
            expected, FileMode.Open, FileAccess.Read, FileShare.Read,
            64 * 1024, FileOptions.SequentialScan);
        try
        {
            // FileShare.Read 不共享删除/写入；句柄持有期间，路径不能被替换。
            if (!SamePath(expected, FinalPath(stream.SafeFileHandle)))
                throw new InvalidDataException("翻唱任务路径发生链接跳转");
            return stream;
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    public static FileStream OpenReadLocked(string file) => OpenLocked(file);

    public static FileStream VerifyAndLock(string file, string expectedSha256, long expectedSize)
    {
        var stream = OpenLocked(file);
        try
        {
            if (stream.Length < 44 || stream.Length > MaxBytes || stream.Length != expectedSize)
                throw new InvalidDataException("翻唱原音频大小不符");
            var header = new byte[12];
            if (stream.Read(header, 0, header.Length) != header.Length
                || Encoding.ASCII.GetString(header, 0, 4) != "RIFF"
                || Encoding.ASCII.GetString(header, 8, 4) != "WAVE")
                throw new InvalidDataException("翻唱原音频不是 WAV");
            stream.Position = 0;
            using var hash = SHA256.Create();
            var actual = Convert.ToHexString(hash.ComputeHash(stream)).ToLowerInvariant();
            if (!string.Equals(actual, expectedSha256, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("翻唱原音频 SHA-256 不符");
            return stream;
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    public static void Verify(string file, string expectedSha256, long expectedSize)
    {
        using var stream = VerifyAndLock(file, expectedSha256, expectedSize);
    }
}
