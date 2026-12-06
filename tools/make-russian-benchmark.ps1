# Local synthetic fixture only; no recordings or remote speech services.
param([switch]$Business)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$out = Join-Path $PSScriptRoot '../test-results'
New-Item -ItemType Directory -Force $out | Out-Null
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $synth.SelectVoice('Microsoft Irina Desktop')
  $synth.Rate = -1
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, ([System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen), ([System.Speech.AudioFormat.AudioChannel]::Mono)
  if ($Business) {
    $synth.SetOutputToWaveFile((Join-Path $out 'synthetic-russian-business.wav'), $format)
    $synth.Speak('Иван Петров подтвердил двадцать пять комплектов. Поставка состоится пятого марта. Бюджет составляет сто двадцать тысяч рублей. Просьба подготовить документы заранее.')
  } else {
    $synth.SetOutputToWaveFile((Join-Path $out 'synthetic-russian.wav'), $format)
    $synth.Speak('Доброе утро коллеги. Сегодня обсудим график поставок на следующую неделю. Новый офис откроется в марте. Просьба подготовить документы к пятнице.')
  }
} finally { $synth.Dispose() }
