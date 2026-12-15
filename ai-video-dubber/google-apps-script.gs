/**
 * StreamHub AI Video Dubber - private translation endpoint.
 * Deploy this file as a Google Apps Script Web App:
 * Execute as: Me
 * Who has access: Anyone
 *
 * This uses the daily translation quota of the Google account that owns
 * the script. Do not publish sensitive/private video transcripts.
 */
function doPost(e) {
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var texts = payload.texts;
    if (!Array.isArray(texts) || texts.length < 1 || texts.length > 20) {
      throw new Error('စာပိုဒ် ၁ မှ ၂၀ အထိသာ တစ်ကြိမ်ပို့နိုင်ပါသည်။');
    }
    var translations = texts.map(function(value) {
      var text = String(value || '').trim();
      if (!text) return '';
      if (text.length > 450) throw new Error('စာပိုဒ်တစ်ခု အလွန်ရှည်နေပါသည်။');
      // Empty source language asks Google Apps Script to detect it automatically.
      return LanguageApp.translate(text, '', 'my');
    });
    return ContentService
      .createTextOutput(JSON.stringify({ translations: translations, detectedLanguage: 'auto' }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ error: String(err && err.message || err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
