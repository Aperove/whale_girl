using System;
using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading.Tasks;
using WhaleLauncher;
static class AutoVoiceChecks
{
 static byte[] Wav(){var data=new byte[8000];Array.Fill(data,(byte)0x20);var b=new byte[44+data.Length];System.Text.Encoding.ASCII.GetBytes("RIFF").CopyTo(b,0);BitConverter.GetBytes(36+data.Length).CopyTo(b,4);System.Text.Encoding.ASCII.GetBytes("WAVE").CopyTo(b,8);System.Text.Encoding.ASCII.GetBytes("fmt ").CopyTo(b,12);BitConverter.GetBytes(16).CopyTo(b,16);BitConverter.GetBytes((short)1).CopyTo(b,20);BitConverter.GetBytes((short)1).CopyTo(b,22);BitConverter.GetBytes(8000).CopyTo(b,24);BitConverter.GetBytes(8000).CopyTo(b,28);BitConverter.GetBytes((short)1).CopyTo(b,32);BitConverter.GetBytes((short)8).CopyTo(b,34);System.Text.Encoding.ASCII.GetBytes("data").CopyTo(b,36);BitConverter.GetBytes(data.Length).CopyTo(b,40);data.CopyTo(b,44);return b;}
 public static async Task Run(string root)
 {
  int count=0;void Check(bool ok){if(!ok)throw new Exception("Automatic voice check failed");count++;}
  var jobs=Path.Combine(root,"data","voice-send-jobs");Directory.CreateDirectory(jobs);
  Check(VoiceSendEngine.CleanChatName("测试群长按鼠标语音输入文字")=="测试群");
  Check(VoiceSendEngine.CleanChatName("测试群")=="测试群");
  var file=Path.Combine(jobs,Guid.NewGuid().ToString("N")+".json");
  Check(AutoVoiceWorker.ValidPath(root,file));Check(!AutoVoiceWorker.ValidPath(root,Path.Combine(root,"outside.json")));
  Check(!AutoVoiceWorker.ValidPath(root,Path.Combine(jobs,"invalid.json")));
  var cover=Path.Combine(jobs,Guid.NewGuid().ToString("N")+".wav");var bytes=Wav();
  File.WriteAllBytes(cover,bytes);var hash=Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
  CoverAudio.Verify(cover,hash,bytes.Length);
  using(var lease=CoverAudio.VerifyAndLock(cover,hash,bytes.Length)){
   try{File.Move(cover,cover+".moved");throw new Exception("locked cover was replaceable");}
   catch(IOException){count++;}
   catch(UnauthorizedAccessException){count++;}
  }
  File.WriteAllBytes(cover,new byte[44]);try{CoverAudio.Verify(cover,hash,44);throw new Exception("bad wav accepted");}catch(InvalidDataException){count++;}
  File.WriteAllBytes(cover,bytes);try{CoverAudio.Verify(cover,new string('0',64),bytes.Length);throw new Exception("bad hash accepted");}catch(InvalidDataException){count++;}
  var outside=Path.Combine(root,"outside-cover.wav");File.WriteAllBytes(outside,bytes);
  var link=cover+".link.wav";File.Delete(link);
  try{
   File.CreateSymbolicLink(link,outside);
   CoverAudio.Verify(link,hash,bytes.Length);
   throw new Exception("symlink cover accepted");
  }catch(InvalidDataException){count++;}catch(IOException){count++;}catch(UnauthorizedAccessException){count++;}
  var jobsTarget=Path.Combine(root,"voice-send-jobs-real");Directory.CreateDirectory(jobsTarget);
  var jobsLink=Path.Combine(root,"data","voice-send-jobs-link");
  try{
   if(Directory.Exists(jobsLink))Directory.Delete(jobsLink);
   Directory.CreateSymbolicLink(jobsLink,jobsTarget);
   var linkedJob=Path.Combine(jobsLink,Guid.NewGuid().ToString("N")+".json");
   Check(!AutoVoiceWorker.ValidPath(root,linkedJob));
  }catch(UnauthorizedAccessException){Console.WriteLine("SKIP symlink path check: privilege unavailable");}
  catch(IOException){Console.WriteLine("SKIP symlink path check: privilege unavailable");}
  var coverJob=JsonSerializer.Deserialize<AutoVoiceWorker.Job>("{\"Mode\":\"cover\",\"Sha256\":\""+hash+"\",\"Size\":"+bytes.Length+",\"Hwnd\":123}");
  Check(coverJob.Mode=="cover"&&coverJob.Hwnd==123&&string.IsNullOrEmpty(coverJob.Text));
  File.WriteAllText(Path.Combine(root,"data","voice-send.json"),"{\"Enabled\":false}");
  File.WriteAllText(file,JsonSerializer.Serialize(new AutoVoiceWorker.Job("模型原本要说的话",123)));
  Check(await AutoVoiceWorker.Run(root,file)==2);
  using var result=JsonDocument.Parse(File.ReadAllText(file+".result"));Check(result.RootElement.GetProperty("Status").GetString()=="failed");
  Check(!File.Exists(file+".ready"));
  Console.WriteLine("PASS "+count+" automatic worker path and disabled-state checks; no UI automation.");
 }
}
