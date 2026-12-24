# Verfahrensdokumentation — Vorlage für den organisatorischen Teil

German on purpose: the reader is the customer's tax adviser and the tax office.

Wer Bücher und Belege elektronisch führt, muss beschreiben können, wie das
geschieht (GoBD Rz. 151–155; in Österreich § 131 BAO). Bei einem Stack dieser
Software besteht die Beschreibung aus zwei Teilen:

1. **Technischer Teil:** `VERFAHRENSDOKUMENTATION.md` im Ordner des Stacks. Ihn
   schreibt `deploy/provision.mjs` aus der tatsächlichen Zusammenstellung:
   Programme, Unveränderbarkeit, Rechte, Sicherung, Löschfristen. Nicht von Hand
   ändern; bei jeder Änderung die alte Fassung aufheben.
2. **Organisatorischer Teil:** diese Vorlage, vom Betrieb ausgefüllt und
   **außerhalb** des Stack-Ordners aufbewahrt, etwa in MOD-09.

Die Vorlage ist eine Gliederung, keine Rechtsberatung. Ob die Beschreibung
genügt, beurteilt die steuerliche Beratung des Betriebs.

---

## Verfahrensdokumentation der Firma ____________________

Fassung vom ____________ · gültig ab ____________ · verantwortlich: ____________

| Fassung | Datum | Was sich geändert hat | Freigegeben von |
| --- | --- | --- | --- |
| 1 | | erste Fassung | |

### 1. Betrieb

- Firma, Anschrift, Steuernummer, Finanzamt:
- Art des Geschäfts:
- Wer führt die Bücher (intern, Steuerberatung):
- Programme außerhalb des Stacks, die Belege erzeugen (Kasse, Lohn, Zahlungsanbieter):

### 2. Ausgangsrechnungen

- Wer schreibt Rechnungen, wer stellt sie aus:
- Wie kommt die Rechnung zum Kunden (die Software versendet keine Datei von selbst):
- Welche Kunden bekommen E-Rechnungen, in welchem Format:
- Wer darf stornieren und gutschreiben:

### 3. Eingangsrechnungen

- Auf welchen Wegen kommen sie an (E-Mail, Post, Portal), wer nimmt sie an:
- Liest die Software ein Postfach (MOD-04, *From a mailbox*): welches, wer
  sieht täglich nach, wer legt mit welcher Begründung beiseite. Was kein Beleg
  wird, löscht sie nach der eingestellten Frist (Standard 180 Tage):
- Papier: Wer scannt, in welcher Qualität, was geschieht mit dem Original:
- Die **Originaldatei** wird beim Erfassen des Belegs hochgeladen; bei einer
  E-Rechnung ist das die XML-Datei oder das hybride PDF, nicht ein Ausdruck davon.
  Verantwortlich:
- Bis wann nach Eingang wird erfasst (GoBD Rz. 47: unbare Vorgänge binnen zehn Tagen):
- Wer prüft sachlich und rechnerisch, wer gibt zur Zahlung frei:

### 4. Zahlungen und Bank

- Wer erstellt Zahlungsläufe, wer unterschreibt bei der Bank:
- Wer ordnet Zahlungseingänge zu, wer darf eine Zahlung zurücknehmen:

### 5. Übergabe an die Buchhaltung

- Wer exportiert (DATEV, BMD), in welchem Rhythmus, an wen:
- Woran wird erkannt, dass ein Zeitraum vollständig übergeben ist:

### 6. Benutzer

- Wer vergibt Rechte, wie wird das Ausscheiden einer Person gemeldet:
- Wer kennt das Passwort des lokalen Verwaltungskontos, wofür wird es benutzt:

### 7. Kontrollen

| Kontrolle | Wie oft | Wer | Wo festgehalten |
| --- | --- | --- | --- |
| Offene Posten gegen Bankkonto | | | |
| Meldung „nicht im Archiv“ in der Rechnungsliste | | | |
| Wiederherstellung der Sicherung geprüft (`backup.sh verify`) | | | |
| Kette des Protokolls geprüft (PS-07 `/api/verify`) | | | |

### 8. Aufbewahrung

- Fristen, die der Betrieb anwendet (vor allem: DE acht Jahre, AT sieben für Belege):
- Belege, die länger gebraucht werden (laufende Prüfung, Rechtsstreit): Die
  Software verlängert die Frist der Archivkopie (PS-06) nicht von selbst. Wer
  achtet darauf:
- Wer hat Zugriff auf den Server und seine Datenträger — die Sperre gegen
  Ändern und Löschen in der Software schützt nicht vor diesen Personen:
- Wo liegen die Belege aus der Zeit vor dieser Software:
- Wie bleiben die Daten lesbar, wenn die Software abgelöst wird:
