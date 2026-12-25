"""The "Try this voice" line, in the language of the chosen voice.

It sounds like a typical agent reply (a fix, a number, a caveat, a question) so people can judge
cadence and feel, and says plainly that it is only a test.
"""
import re
import subprocess

import local_voices

TEST_LINES = {
    "en": (
        "This is a voice test. Here's how a typical reply might sound: I've fixed the bug and "
        "added a test for it. All 42 tests pass now. One thing I couldn't check: the staging "
        "server was down. Should I deploy once it's back? End of test. If you like this voice, "
        "you're all set."
    ),
    "fr": (
        "Ceci est un test de voix. Voici à quoi pourrait ressembler une réponse typique : j'ai "
        "corrigé le bug et ajouté un test. Les 42 tests passent maintenant. Une chose que je n'ai "
        "pas pu vérifier : le serveur de préproduction était hors ligne. Je déploie dès qu'il "
        "revient ? Fin du test. Si cette voix vous plaît, tout est prêt."
    ),
    "es": (
        "Esto es una prueba de voz. Así podría sonar una respuesta típica: he corregido el error "
        "y he añadido una prueba. Las 42 pruebas pasan ahora. Algo que no pude comprobar: el "
        "servidor de pruebas estaba caído. ¿Despliego cuando vuelva? Fin de la prueba. Si te "
        "gusta esta voz, ya está todo listo."
    ),
    "de": (
        "Dies ist ein Stimmtest. So könnte eine typische Antwort klingen: Ich habe den Fehler "
        "behoben und einen Test dafür hinzugefügt. Alle 42 Tests laufen jetzt durch. Eines "
        "konnte ich nicht prüfen: Der Staging-Server war nicht erreichbar. Soll ich ausrollen, "
        "sobald er wieder läuft? Ende des Tests. Wenn dir diese Stimme gefällt, ist alles bereit."
    ),
    "it": (
        "Questo è un test della voce. Ecco come potrebbe suonare una risposta tipica: ho "
        "corretto il bug e aggiunto un test. Ora tutti i 42 test passano. Una cosa che non ho "
        "potuto verificare: il server di staging era irraggiungibile. Faccio il deploy appena "
        "torna online? Fine del test. Se questa voce ti piace, è tutto pronto."
    ),
    "pt": (
        "Este é um teste de voz. Veja como uma resposta típica pode soar: corrigi o erro e "
        "adicionei um teste. Os 42 testes passam agora. Uma coisa que não consegui verificar: "
        "o servidor de homologação estava fora do ar. Faço o deploy quando ele voltar? Fim do "
        "teste. Se você gostou desta voz, está tudo pronto."
    ),
    "nl": (
        "Dit is een stemtest. Zo kan een typisch antwoord klinken: ik heb de bug opgelost en er "
        "een test voor toegevoegd. Alle 42 tests slagen nu. Eén ding kon ik niet controleren: de "
        "stagingserver lag eruit. Zal ik uitrollen zodra hij terug is? Einde van de test. Als je "
        "deze stem goed vindt, ben je klaar."
    ),
    "pl": (
        "To jest test głosu. Tak może brzmieć typowa odpowiedź: naprawiłem błąd i dodałem do "
        "niego test. Wszystkie 42 testy przechodzą. Jednego nie mogłem sprawdzić: serwer "
        "testowy nie działał. Czy mam wdrożyć, gdy wróci? Koniec testu. Jeśli ten głos ci "
        "odpowiada, wszystko gotowe."
    ),
    "ru": (
        "Это проверка голоса. Так может звучать типичный ответ: я исправил ошибку и добавил для "
        "неё тест. Все 42 теста теперь проходят. Одно я не смог проверить: тестовый сервер был "
        "недоступен. Развернуть, когда он заработает? Конец проверки. Если вам нравится этот "
        "голос, всё готово."
    ),
    "sv": (
        "Det här är ett rösttest. Så här kan ett typiskt svar låta: jag har rättat felet och lagt "
        "till ett test för det. Alla 42 tester går igenom nu. En sak kunde jag inte kontrollera: "
        "testservern låg nere. Ska jag driftsätta när den är tillbaka? Slut på testet. Om du "
        "gillar den här rösten är allt klart."
    ),
    "tr": (
        "Bu bir ses testidir. Tipik bir yanıt şöyle duyulabilir: hatayı düzelttim ve bunun için "
        "bir test ekledim. 42 testin hepsi artık geçiyor. Kontrol edemediğim bir şey var: test "
        "sunucusu çalışmıyordu. Geri geldiğinde dağıtayım mı? Test sonu. Bu sesi beğendiyseniz "
        "her şey hazır."
    ),
    "zh": (
        "这是一段语音测试。典型的回复听起来可能是这样的：我已经修复了这个错误，并为它添加了测试。"
        "现在全部 42 个测试都通过了。有一点我没能检查：预发布服务器当时宕机了。等它恢复后要我部署吗？"
        "测试结束。如果你喜欢这个声音，就可以直接使用了。"
    ),
    "ja": (
        "これは音声テストです。典型的な返信はこのように聞こえます。バグを修正し、そのためのテストを追加しました。"
        "42 件のテストはすべて成功しています。ひとつ確認できなかった点があります。ステージングサーバーが停止していました。"
        "復旧したらデプロイしましょうか？テストは以上です。この声が気に入ったら、準備完了です。"
    ),
    "ko": (
        "음성 테스트입니다. 일반적인 답변은 이렇게 들릴 수 있습니다. 버그를 고치고 테스트를 추가했습니다. "
        "이제 42개 테스트가 모두 통과합니다. 한 가지는 확인하지 못했습니다. 스테이징 서버가 다운되어 있었습니다. "
        "서버가 복구되면 배포할까요? 테스트를 마칩니다. 이 목소리가 마음에 드시면 준비가 끝났습니다."
    ),
    "ar": (
        "هذا اختبار للصوت. هكذا قد يبدو رد نموذجي: أصلحت الخطأ وأضفت اختبارًا له. "
        "تنجح الآن جميع الاختبارات الاثنين والأربعين. هناك أمر واحد لم أتمكن من التحقق منه: "
        "كان خادم الاختبار متوقفًا. هل أنشر التحديث عندما يعود؟ انتهى الاختبار. "
        "إذا أعجبك هذا الصوت، فكل شيء جاهز."
    ),
    "hi": (
        "यह एक आवाज़ परीक्षण है। एक सामान्य जवाब कुछ ऐसा सुनाई दे सकता है: मैंने बग ठीक कर दिया है "
        "और उसके लिए एक टेस्ट जोड़ दिया है। अब सभी 42 टेस्ट पास हो रहे हैं। एक चीज़ मैं जाँच नहीं पाया: "
        "स्टेजिंग सर्वर बंद था। उसके वापस आने पर क्या मैं डिप्लॉय कर दूँ? परीक्षण समाप्त। "
        "अगर आपको यह आवाज़ पसंद है, तो सब तैयार है।"
    ),
}


def language(voice_id):
    """Two-letter language of Piper, Edge, Kokoro, NeuTTS or discovered system voice IDs."""
    voice = str(voice_id or "")
    if voice.startswith("kokoro:"):
        locale = local_voices.KOKORO_LANGUAGES.get(voice[7:9], "en-US")
        return locale.split("-", 1)[0].lower()
    if voice.startswith("neutts:"):
        locale = local_voices.NEUTTS_LANGUAGES.get(voice[7:], "en-US")
        return locale.split("-", 1)[0].lower()
    if voice.startswith("system:"):
        name = voice[7:]
        try:
            locale = next((lang for key, _, lang in local_voices.system_voices() if key == name), "en-US")
        except (OSError, subprocess.SubprocessError):
            locale = "en-US"
        return locale.split("-", 1)[0].lower()
    name = voice.split(":", 1)[-1]
    match = re.match(r"([a-z]{2,3})[_-]", name)
    return match.group(1) if match else "en"


def test_line(voice_id):
    return TEST_LINES.get(language(voice_id), TEST_LINES["en"])
