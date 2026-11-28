using System;
using System.IO;

namespace RevitMCPCommandSet.Services.Fmc
{
    /// <summary>
    /// Path rules shared by FmcCentral (no Revit types): a build or throwaway path must be a local strict
    /// subfolder of %LOCALAPPDATA%\Formcraft\central-temp, never the temp root itself.
    /// </summary>
    public static class FmcCentralPaths
    {
        public static string TempRoot()
        {
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(local)) local = Path.GetTempPath();
            return Path.GetFullPath(Path.Combine(local, "Formcraft", "central-temp"));
        }

        public static string Canonical(string path)
        {
            if (string.IsNullOrWhiteSpace(path)) return "";
            try { return Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar); }
            catch (Exception) { return ""; }
        }

        public static bool IsUnc(string path)
        {
            string c = Canonical(path);
            string raw = (path ?? "").Trim();
            return c.StartsWith(@"\\", StringComparison.Ordinal) || raw.StartsWith(@"\\", StringComparison.Ordinal);
        }

        public static bool IsNetwork(string path)
        {
            if (IsUnc(path)) return true;
            string c = Canonical(path);
            if (c.Length < 2 || c[1] != ':') return false;
            try { return new DriveInfo(c.Substring(0, 2)).DriveType == DriveType.Network; }
            catch (Exception) { return true; } // fail closed: an unreadable drive is not a safe temp
        }

        /// <summary>True when path is root itself or a file/folder inside it.</summary>
        public static bool IsUnder(string path, string root)
        {
            string c = Canonical(path), r = Canonical(root);
            if (c.Length == 0 || r.Length == 0) return false;
            return c.Equals(r, StringComparison.OrdinalIgnoreCase)
                || c.StartsWith(r + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>A build or throwaway path must canonicalise to a local (non-UNC, non-network) strict subfolder of TempRoot(), never the root itself.</summary>
        public static bool IsSafeTempPath(string path)
        {
            if (string.IsNullOrWhiteSpace(path) || IsUnc(path) || IsNetwork(path)) return false;
            string c = Canonical(path), r = Canonical(TempRoot());
            if (c.Length == 0 || r.Length == 0) return false;
            if (c.Equals(r, StringComparison.OrdinalIgnoreCase)) return false;
            if (!c.StartsWith(r + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return false;
            // FC-8: a junction or symbolic link on any existing component from the root to the leaf (the root included) is refused
            return ReparsePointOnPath(c, r).Length == 0;
        }

        /// <summary>True when the file or folder exists and is a reparse point (junction, symbolic link). An unreadable path counts as a link (fail closed); a missing one does not.</summary>
        public static bool IsReparsePoint(string path)
        {
            try { return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0; }
            catch (FileNotFoundException) { return false; }
            catch (DirectoryNotFoundException) { return false; }
            catch (Exception) { return true; }
        }

        /// <summary>The first existing component, from root itself down to path, that is a reparse point; empty when there is none or path is not under root.</summary>
        public static string ReparsePointOnPath(string path, string root)
        {
            string c = Canonical(path), r = Canonical(root);
            if (c.Length == 0 || r.Length == 0 || !IsUnder(c, r)) return "";
            if (IsReparsePoint(r)) return r;
            string rest = c.Length > r.Length ? c.Substring(r.Length) : "";
            string cur = r;
            foreach (string part in rest.Split(new char[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries))
            {
                cur = Path.Combine(cur, part);
                if (IsReparsePoint(cur)) return cur;
            }
            return "";
        }

        /// <summary>Deletes every junction or symbolic link inside dir (the link itself, never what it points at), so a recursive delete cannot reach outside the tree.</summary>
        public static void RemoveLinksInside(string dir)
        {
            if (!Directory.Exists(dir)) return;
            foreach (string sub in Directory.GetDirectories(dir))
            {
                if (IsReparsePoint(sub)) Directory.Delete(sub, false);
                else RemoveLinksInside(sub);
            }
            foreach (string file in Directory.GetFiles(dir))
            {
                if (IsReparsePoint(file)) File.Delete(file);
            }
        }
    }
}
