using System;
using System.Diagnostics;
using System.IO;
using RevitMCPCommandSet.Services.Fmc;

// Exit 0 when IsSafeTempPath refuses the temp root itself and accepts only a local strict subfolder.
int failed = 0, total = 0;
void Check(string name, bool actual, bool expected)
{
    total++;
    if (actual != expected)
    {
        failed++;
        Console.WriteLine("FAIL " + name + ": expected " + expected + ", got " + actual);
    }
}

string root = FmcCentralPaths.TempRoot();
string sub = Path.Combine(root, "job", "a.rvt");
string trailing = root + Path.DirectorySeparatorChar;
string neighbour = root + "-evil" + Path.DirectorySeparatorChar + "a.rvt";
string outside = Path.Combine(Path.GetTempPath(), "fmc-central-temp-outside", "a.rvt");
string unc = @"\\srv\bim\t\a.rvt";

Check("IsUnder(root, root) still true (promote must keep treating the root as under itself)", FmcCentralPaths.IsUnder(root, root), true);
Check("IsUnder(sub, root)", FmcCentralPaths.IsUnder(sub, root), true);
Check("IsUnder(neighbour, root) is false", FmcCentralPaths.IsUnder(neighbour, root), false);
Check("IsSafeTempPath(root) is false: the root itself is refused", FmcCentralPaths.IsSafeTempPath(root), false);
Check("IsSafeTempPath(root with trailing slash) is false", FmcCentralPaths.IsSafeTempPath(trailing), false);
Check("IsSafeTempPath(strict subfolder) is true on a local disk", FmcCentralPaths.IsSafeTempPath(sub), true);
Check("IsSafeTempPath(neighbour) is false", FmcCentralPaths.IsSafeTempPath(neighbour), false);
Check("IsSafeTempPath(outside) is false", FmcCentralPaths.IsSafeTempPath(outside), false);
Check("IsSafeTempPath(UNC) is false", FmcCentralPaths.IsSafeTempPath(unc), false);
Check("IsUnc(UNC)", FmcCentralPaths.IsUnc(unc), true);
Check("Canonical(trailing slash) equals root", FmcCentralPaths.Canonical(trailing).Equals(FmcCentralPaths.Canonical(root), StringComparison.OrdinalIgnoreCase), true);

// FC-8 (KL-T16..T19): junctions need no admin. A scratch tree under the OS temp stands in for central-temp; the real one is never touched.
bool MakeJunction(string link, string target)
{
    var psi = new ProcessStartInfo("cmd.exe", "/c mklink /J \"" + link + "\" \"" + target + "\"")
    {
        UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
    };
    using (var proc = Process.Start(psi))
    {
        proc.StandardOutput.ReadToEnd();
        proc.StandardError.ReadToEnd();
        proc.WaitForExit();
        return proc.ExitCode == 0;
    }
}

string scratch = Path.Combine(Path.GetTempPath(), "fmc-central-links-" + Guid.NewGuid().ToString("N"));
string fakeRoot = Path.Combine(scratch, "central-temp");
string sentinel = Path.Combine(scratch, "sentinel");
string keep = Path.Combine(sentinel, "keep.txt");
try
{
    Directory.CreateDirectory(Path.Combine(fakeRoot, "job"));
    Directory.CreateDirectory(sentinel);
    File.WriteAllText(keep, "sentinel");

    Check("IsReparsePoint(missing path) is false", FmcCentralPaths.IsReparsePoint(Path.Combine(fakeRoot, "nope")), false);
    Check("IsReparsePoint(plain folder) is false", FmcCentralPaths.IsReparsePoint(Path.Combine(fakeRoot, "job")), false);
    Check("KL-T16 no link on a plain path", FmcCentralPaths.ReparsePointOnPath(Path.Combine(fakeRoot, "job", "a.rvt"), fakeRoot).Length == 0, true);

    string parentLink = Path.Combine(fakeRoot, "linkparent");
    bool made = MakeJunction(parentLink, sentinel);
    Check("junction created (mklink /J)", made, true);
    if (made)
    {
        Check("KL-T16 junction as a parent component is found",
            FmcCentralPaths.ReparsePointOnPath(Path.Combine(parentLink, "job", "a.rvt"), fakeRoot).Equals(FmcCentralPaths.Canonical(parentLink), StringComparison.OrdinalIgnoreCase), true);
        Check("IsReparsePoint(junction) is true", FmcCentralPaths.IsReparsePoint(parentLink), true);
        Directory.Delete(parentLink, false);
        Check("removing the link left the sentinel file", File.Exists(keep), true);
    }

    string inner = Path.Combine(fakeRoot, "job", "inner");
    if (MakeJunction(inner, sentinel))
    {
        FmcCentralPaths.RemoveLinksInside(Path.Combine(fakeRoot, "job"));
        Check("KL-T17 junction inside the tree is removed", Directory.Exists(inner), false);
        Check("KL-T17 the sentinel folder survives", Directory.Exists(sentinel), true);
        Check("KL-T17 the sentinel file survives", File.Exists(keep), true);
    }
    else Check("junction inside the tree created", false, true);

    string rootLink = Path.Combine(scratch, "rootlink");
    if (MakeJunction(rootLink, fakeRoot))
    {
        Check("KL-T18 the temp root itself being a link is found",
            FmcCentralPaths.ReparsePointOnPath(Path.Combine(rootLink, "job", "a.rvt"), rootLink).Equals(FmcCentralPaths.Canonical(rootLink), StringComparison.OrdinalIgnoreCase), true);
        Directory.Delete(rootLink, false);
    }
    else Check("root junction created", false, true);
}
finally
{
    try { FmcCentralPaths.RemoveLinksInside(scratch); Directory.Delete(scratch, true); }
    catch (Exception e) { Console.WriteLine("cleanup: " + e.Message); }
}
Console.WriteLine(total + " central temp-path cases, " + failed + " failed");
return failed == 0 ? 0 : 1;
